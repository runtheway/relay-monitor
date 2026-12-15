import test from "node:test";
import assert from "node:assert/strict";
import {
  targetPrice,
  applyBatchDelta,
  applyFloorToDraft,
  applyPublicFollow,
  applyUserGroupBatchDelta,
  applyUserGroupCostFloor,
  applyUserGroupFloor,
  buildCreateChannelGroupPlan,
  buildCreateCustomerGroupPlan,
  buildDraftPlan,
  buildUserGroupDraftPlan,
  buildUserGroupViews,
  hasRevertibleChanges,
  initGroupDraft,
  initUserGroupDraft,
  parseRegisterRatio,
  pickInitialGroup,
  pickInitialUserGroup,
  ratioFromPriceCny,
  suggestCustomerGroupName,
  validateChannelGroupDescription,
  validateNewChannelGroupName,
  validateNewUserGroupName,
} from "./pricing-format.ts";

const sampleGroup = {
  name: "claude-pro",
  inGroupRatio: true,
  publicRatio: 0.8,
  publicPriceCny: 1.6,
  overrideCount: 2,
  belowCostCount: 2,
  channelCount: 2,
  cost: { minCny: 1.5, maxCny: 1.7, knownChannels: 2, totalChannels: 2, fixedChannels: 0, missingChannels: 0, sources: [] },
  overrides: [
    { userGroup: "vip_a", ratio: 0.7, priceCny: 1.4, diffFromPublicCny: -0.2, activeUsers: 3, totalUsers: 4, sampleUsers: ["alice"], belowCost: true },
    { userGroup: "vip_b", ratio: 0.65, priceCny: 1.3, diffFromPublicCny: -0.3, activeUsers: 1, totalUsers: 1, sampleUsers: ["bob"], belowCost: true },
  ],
};

test("毛利率建议使用最高参考成本并向上取整，不低于目标毛利率", () => {
  assert.deepEqual(targetPrice(2.376, 20, 3), { price: 2.97, ratio: 0.99 });
  const target = targetPrice(6.7057 * 0.33, 25, 7);
  assert.ok(target.ratio * 7 * 0.75 >= 6.7057 * 0.33);
  assert.equal(targetPrice(1, 100, 3), null);
});

test("改公开价按原差额跟调专属价，并按本次保底价夹紧", () => {
  const initial = initGroupDraft(sampleGroup);
  const withFloor = { ...initial, floorPriceText: "1.75" };
  const updated = applyPublicFollow(withFloor, sampleGroup, "2.0");
  assert.equal(updated.overrides.vip_a.priceText, "1.8");
  assert.equal(updated.overrides.vip_a.floored, false);
  assert.equal(updated.overrides.vip_b.priceText, "1.75");
  assert.equal(updated.overrides.vip_b.floored, true);

  const plan = buildDraftPlan(sampleGroup, updated, 2, new Map());
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.publicChange, { action: "set", ratio: 1 });
  assert.deepEqual(plan.overrideChanges, [
    { userGroup: "vip_a", action: "set", ratio: 0.9 },
    { userGroup: "vip_b", action: "set", ratio: 0.875 },
  ]);
  assert.equal(plan.belowCostCount, 0);
  assert.equal(plan.flooredCount, 1);
});

test("取消勾选的客户组跳过跟调、加减和提交，标记恢复公开价生成 remove 动作", () => {
  let draft = initGroupDraft(sampleGroup);
  draft.overrides.vip_b = { ...draft.overrides.vip_b, selected: false };
  draft = applyPublicFollow(draft, sampleGroup, "1.9");
  assert.equal(draft.overrides.vip_a.priceText, "1.7");
  assert.equal(draft.overrides.vip_b.priceText, "1.3");

  draft = applyBatchDelta(draft, 0.1, false);
  assert.equal(draft.overrides.vip_a.priceText, "1.8");
  assert.equal(draft.overrides.vip_b.priceText, "1.3");

  draft.overrides.vip_a = { ...draft.overrides.vip_a, action: "remove" };
  const plan = buildDraftPlan(sampleGroup, draft, 2, new Map());
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.overrideChanges, [{ userGroup: "vip_a", action: "remove" }]);
  assert.equal(plan.items.find((i) => i.userGroup === "vip_a")?.effectiveAfterPriceCny, 1.9);
});

test("拉齐保底价只上调低于保底的已勾选行，并拒绝 0 与超限倍率", () => {
  const draft = initGroupDraft(sampleGroup);
  const { draft: lifted, lifted: count } = applyFloorToDraft(draft, 1.5);
  assert.equal(count, 2);
  assert.equal(lifted.publicPriceText, "1.6");
  assert.equal(lifted.overrides.vip_a.priceText, "1.5");
  assert.equal(lifted.overrides.vip_b.priceText, "1.5");
  assert.equal(ratioFromPriceCny(0, 2), null);
  assert.equal(ratioFromPriceCny(2500, 2), null);
});

test("非整除售价系数下拉齐保底价向上取 6 位倍率，确保满足后端保底校验", () => {
  const g3 = {
    ...sampleGroup,
    publicRatio: 0.5,
    publicPriceCny: 1.5,
    overrides: [{ ...sampleGroup.overrides[0], ratio: 0.4, priceCny: 1.2 }],
  };
  const { draft } = applyFloorToDraft(initGroupDraft(g3), 1.75, 3);
  const plan = buildDraftPlan(g3, draft, 3, new Map());
  assert.equal(plan.floorCny, 1.75);
  assert.equal(plan.publicChange.ratio, 0.583334);
  assert.ok(plan.publicChange.ratio * 3 >= 1.75);
});

test("默认选中优先挑低于参考成本的分组，其次有专属价的分组", () => {
  const safe = { ...sampleGroup, name: "safe", belowCostCount: 0, overrideCount: 0 };
  const over = { ...sampleGroup, name: "over", belowCostCount: 0, overrideCount: 3 };
  assert.equal(pickInitialGroup([safe, over, sampleGroup]), "claude-pro");
  assert.equal(pickInitialGroup([safe, over]), "over");
  assert.equal(pickInitialGroup([safe, over, sampleGroup], "safe"), "safe");
});

test("按客户视角反查专属价、逐渠道拉齐参考成本并生成跨渠道提交计划", () => {
  const secondGroup = {
    ...sampleGroup,
    name: "gpt-pro",
    publicRatio: 1.0,
    publicPriceCny: 2.0,
    cost: { minCny: 1.4, maxCny: 1.85, knownChannels: 1, totalChannels: 1, fixedChannels: 0, missingChannels: 0, sources: [] },
    overrides: [
      { userGroup: "vip_a", ratio: 0.8, priceCny: 1.6, diffFromPublicCny: -0.4, activeUsers: 3, totalUsers: 4, sampleUsers: ["alice"], belowCost: true },
    ],
  };
  const data = {
    own: { id: "own", name: "主站", namespaceKey: "ns", sellRate: 2, sellRateConfigured: true },
    asOf: 1,
    tz: "Asia/Shanghai",
    baseHash: "0".repeat(64),
    aliasKeysPresent: [],
    pendingRevision: null,
    summary: { channelGroupCount: 2, overrideUserGroupCount: 2, overrideEntryCount: 3, belowCostGroupCount: 2, belowCostEntryCount: 3 },
    userGroups: [
      { name: "vip_a", activeUsers: 3, totalUsers: 4, sampleUsers: ["alice"] },
      { name: "vip_b", activeUsers: 1, totalUsers: 1, sampleUsers: ["bob"] },
      { name: "default", activeUsers: 5, totalUsers: 5, sampleUsers: ["carol"] },
    ],
    channelGroups: [sampleGroup, secondGroup],
  };
  const views = buildUserGroupViews(data);
  assert.equal(pickInitialUserGroup(views), "vip_a");
  const vipA = views.find((v) => v.name === "vip_a");
  assert.deepEqual(vipA.overrides.map((o) => o.channelGroup), ["claude-pro", "gpt-pro"]);

  const chMap = new Map(data.channelGroups.map((g) => [g.name, g]));
  const { draft: lifted, lifted: count } = applyUserGroupCostFloor(initUserGroupDraft(vipA), chMap, 2);
  assert.equal(count, 2);
  assert.equal(lifted.overrides["claude-pro"].priceText, "1.7");
  assert.equal(lifted.overrides["gpt-pro"].priceText, "1.85");

  const plan = buildUserGroupDraftPlan(vipA, lifted, 2, chMap);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.belowCostCount, 0);
  assert.deepEqual(plan.changes, [
    { channelGroup: "claude-pro", action: "set", ratio: 0.85 },
    { channelGroup: "gpt-pro", action: "set", ratio: 0.925 },
  ]);
});

test("按客户视角批量加减、自定义保底与恢复公开价正确生成 changes", () => {
  const data = {
    own: { id: "own", name: "主站", namespaceKey: "ns", sellRate: 3, sellRateConfigured: true },
    asOf: 1,
    tz: "Asia/Shanghai",
    baseHash: "0".repeat(64),
    aliasKeysPresent: [],
    pendingRevision: null,
    summary: { channelGroupCount: 1, overrideUserGroupCount: 1, overrideEntryCount: 1, belowCostGroupCount: 1, belowCostEntryCount: 1 },
    userGroups: [{ name: "vip_a", activeUsers: 1, totalUsers: 1, sampleUsers: ["alice"] }],
    channelGroups: [{ ...sampleGroup, publicRatio: 0.6, publicPriceCny: 1.8, overrides: [{ ...sampleGroup.overrides[0], ratio: 0.4, priceCny: 1.2 }] }],
  };
  const chMap = new Map(data.channelGroups.map((g) => [g.name, g]));
  const vipA = buildUserGroupViews(data)[0];
  let draft = applyUserGroupBatchDelta(initUserGroupDraft(vipA), 0.2, 3);
  assert.equal(draft.overrides["claude-pro"].priceText, "1.4");
  const { draft: floored } = applyUserGroupFloor(draft, 1.75, 3);
  const plan = buildUserGroupDraftPlan(vipA, floored, 3, chMap);
  assert.equal(plan.floorCny, 1.75);
  assert.equal(plan.changes[0].ratio, 0.583334);
  assert.ok(plan.changes[0].ratio * 3 >= 1.75);

  const removed = { ...floored, overrides: { "claude-pro": { ...floored.overrides["claude-pro"], action: "remove" } } };
  const rmPlan = buildUserGroupDraftPlan(vipA, removed, 3, chMap);
  assert.deepEqual(rmPlan.changes, [{ channelGroup: "claude-pro", action: "remove" }]);
});

test("第二阶段：新建客户组名校验、建议名生成、注册倍率与建组计划", () => {
  const existing = new Set(["vip_a", "claude-pro", "alice"]);
  assert.ok(validateNewUserGroupName("", existing));
  assert.ok(validateNewUserGroupName("bad,name", existing));
  assert.ok(validateNewUserGroupName("bad\u0085ctrl", existing));
  assert.ok(validateNewUserGroupName("default", existing));
  assert.ok(validateNewUserGroupName("auto", existing));
  assert.equal(validateNewUserGroupName("Auto", existing), null);
  assert.ok(validateNewUserGroupName("vip_a", existing));
  assert.ok(validateNewUserGroupName("x".repeat(65), existing));
  assert.equal(validateNewUserGroupName("😀".repeat(64), existing), null);
  assert.equal(validateNewUserGroupName("Client_A", existing), null);

  assert.equal(suggestCustomerGroupName("alice", existing), "alice_2");
  assert.equal(suggestCustomerGroupName("default", existing), "default_custom");
  assert.equal(suggestCustomerGroupName("bob,1", existing), "bob_1");

  assert.equal(parseRegisterRatio("10"), 10);
  assert.equal(parseRegisterRatio("0.123456"), 0.123456);
  assert.equal(parseRegisterRatio("0.1234567"), null);
  assert.equal(parseRegisterRatio("1e-13"), null);
  assert.equal(parseRegisterRatio("1001"), null);
  assert.equal(parseRegisterRatio("0"), null);

  const chMap = new Map([[sampleGroup.name, sampleGroup]]);
  const plan = buildCreateCustomerGroupPlan(
    {
      userGroupText: "client_new",
      registerRatioText: "10",
      rows: [{ channelGroup: "claude-pro", priceText: "1.5" }],
    },
    2,
    chMap,
    existing,
  );
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.userGroup, "client_new");
  assert.equal(plan.registerRatio, 10);
  assert.equal(plan.belowCostCount, 1);
  assert.deepEqual(plan.changes, [{ channelGroup: "claude-pro", action: "set", ratio: 0.75 }]);
  assert.equal(plan.items[0].diffFromPublicCny, -0.1);
  assert.equal(plan.items[0].marginCny, -0.2);

  const badPlan = buildCreateCustomerGroupPlan(
    {
      userGroupText: "client_new",
      registerRatioText: "10",
      rows: [],
    },
    2,
    chMap,
    existing,
  );
  assert.ok(badPlan.errors.length > 0);
});

test("第二阶段：仅包含注册项或无已写入专属价的记录隐藏回滚按钮", () => {
  const baseRev = {
    id: 1,
    stationId: "own",
    channelGroup: null,
    actor: "admin",
    kind: "apply",
    sourceRevisionId: null,
    sellRate: 2,
    sellRateConfigured: true,
    floorCny: null,
    summary: "新建",
    status: "applied",
    changes: [
      {
        target: "user_group_register",
        channelGroup: null,
        userGroup: "client_new",
        action: "set",
        beforeRatio: null,
        afterRatio: 10,
        beforePriceCny: null,
        afterPriceCny: null,
        effectiveAfterPriceCny: null,
        applied: true,
      },
    ],
    errorMessage: null,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
  assert.equal(hasRevertibleChanges(baseRev), false);
  assert.equal(
    hasRevertibleChanges({
      ...baseRev,
      changes: [
        ...baseRev.changes,
        {
          target: "override",
          channelGroup: "claude-pro",
          userGroup: "client_new",
          action: "set",
          beforeRatio: null,
          afterRatio: 0.75,
          beforePriceCny: null,
          afterPriceCny: 1.5,
          effectiveAfterPriceCny: 1.5,
          applied: true,
        },
      ],
    }),
    true,
  );
  assert.equal(
    hasRevertibleChanges({
      ...baseRev,
      status: "unchanged",
    }),
    false,
  );
});

test("渠道分组 Phase A：新建校验、说明校验与建组记录回滚可见性", () => {
  const existing = new Set(["claude-pro", "vip_a"]);
  const existingChannels = ["claude-pro"];
  assert.ok(validateNewChannelGroupName("", existing, existingChannels));
  assert.ok(validateNewChannelGroupName("bad,name", existing, existingChannels));
  assert.ok(validateNewChannelGroupName("default", existing, existingChannels));
  assert.ok(validateNewChannelGroupName("Default", existing, existingChannels));
  assert.ok(validateNewChannelGroupName("auto", existing, existingChannels));
  assert.ok(validateNewChannelGroupName("AUTO", existing, existingChannels));
  assert.ok(validateNewChannelGroupName("claude-pro", existing, existingChannels));
  assert.ok(validateNewChannelGroupName("CLAUDE-PRO", existing, existingChannels));
  assert.ok(validateNewChannelGroupName("a".repeat(65), existing, existingChannels));
  assert.equal(validateNewChannelGroupName("𠮷".repeat(64), existing, existingChannels), null);
  assert.ok(validateNewChannelGroupName("𠮷".repeat(65), existing, existingChannels));
  assert.equal(validateNewChannelGroupName("claude-vip", existing, existingChannels), null);

  assert.equal(validateChannelGroupDescription("正常渠道分组说明"), null);
  assert.equal(validateChannelGroupDescription("𠮷".repeat(200)), null);
  assert.ok(validateChannelGroupDescription("𠮷".repeat(201)));
  assert.ok(validateChannelGroupDescription("含\n换行"));
  assert.ok(validateChannelGroupDescription("字".repeat(201)));

  const okPlan = buildCreateChannelGroupPlan(
    { nameText: " claude-vip ", priceText: "2.4", descriptionText: " 直连 ", defaultUsable: true },
    2,
    existing,
    existingChannels,
  );
  assert.deepEqual(okPlan.errors, []);
  assert.equal(okPlan.name, "claude-vip");
  assert.equal(okPlan.publicRatio, 1.2);
  assert.equal(okPlan.publicPriceCny, 2.4);
  assert.equal(okPlan.description, "直连");
  assert.equal(okPlan.defaultUsable, true);

  const badPlan = buildCreateChannelGroupPlan(
    { nameText: "default", priceText: "0", descriptionText: "x".repeat(201), defaultUsable: false },
    2,
    existing,
  );
  assert.equal(badPlan.errors.length, 3);

  const hiddenCreateRev = {
    id: 9,
    stationId: "own",
    channelGroup: "claude-vip",
    actor: "admin",
    kind: "create_channel_group",
    sourceRevisionId: null,
    sellRate: 2,
    sellRateConfigured: true,
    floorCny: null,
    summary: "新建渠道分组",
    status: "applied",
    changes: [
      { target: "channel_group_create", channelGroup: "claude-vip", userGroup: null, action: "set", afterRatio: 1.2, applied: true },
    ],
    errorMessage: null,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
  assert.equal(hasRevertibleChanges(hiddenCreateRev), false);
  assert.equal(
    hasRevertibleChanges({
      ...hiddenCreateRev,
      changes: [
        ...hiddenCreateRev.changes,
        {
          target: "channel_group_visibility",
          channelGroup: "claude-vip",
          userGroup: null,
          action: "set",
          beforeDefaultUsable: false,
          afterDefaultUsable: true,
          beforeDescription: null,
          afterDescription: "直连",
          applied: true,
        },
      ],
    }),
    true,
  );
  assert.equal(
    hasRevertibleChanges({
      ...hiddenCreateRev,
      kind: "delete_channel_group",
      changes: [
        { target: "channel_group_delete_visibility", channelGroup: "claude-vip", userGroup: null, action: "remove", applied: true },
        { target: "channel_group_delete_ratio", channelGroup: "claude-vip", userGroup: null, action: "remove", applied: true },
      ],
    }),
    false,
  );
  assert.equal(
    hasRevertibleChanges({
      ...hiddenCreateRev,
      kind: "delete_channel_group",
      changes: [
        { target: "channel_group_visibility", channelGroup: "claude-vip", userGroup: null, action: "remove", applied: true },
      ],
    }),
    false,
  );
});

test("未在主站倍率表注册的分组支持显式首次写入当前 1× 公开价", () => {
  const unregistered = {
    ...sampleGroup,
    name: "usable-only",
    inGroupRatio: false,
    publicRatio: 1,
    publicPriceCny: 2,
    overrides: [],
    overrideCount: 0,
    belowCostCount: 0,
  };
  const idle = initGroupDraft(unregistered);
  assert.equal(buildDraftPlan(unregistered, idle, 2, new Map()).publicChange, null);

  const explicit = { ...idle, commitInitialPublic: true };
  const plan = buildDraftPlan(unregistered, explicit, 2, new Map());
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.publicChange, { action: "set", ratio: 1 });
  assert.equal(plan.items[0].isNew, true);
  assert.equal(plan.items[0].beforeRatio, null);
  assert.equal(plan.items[0].beforePriceCny, null);
});
