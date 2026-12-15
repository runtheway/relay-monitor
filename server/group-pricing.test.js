import assert from "node:assert/strict";
import test from "node:test";
import { applyGroupPricing, assignGroupPricingUser, createGroupPricingChannelGroup, createGroupPricingCustomerGroup, deleteGroupPricingChannelGroup, getGroupPricing,
  groupPricingErrorResponse, listGroupPricingAssignments, listGroupPricingRevisions, previewGroupPricingUserAssignment,
  rollbackGroupPricing, updateGroupPricingChannelGroupVisibility } from "./group-pricing.js";
import { groupPricingFixture, userAssignmentEnv } from "./test-support/group-pricing-fixture.js";
import { createReconciliationModule } from "./reconciliation.js";
import { canonicalBillingKey } from "../lib/reconciliation-scope-policy.js";
import { planChannelGroupDelete } from "../lib/group-pricing.js";

const actor = { actor: "tester" };
const applyInput = (baseHash) => ({ channelGroup: "gold", baseHash, publicChange: { action: "set", ratio: 2 },
  overrideChanges: [{ userGroup: "alice", action: "set", ratio: 1.8 }], note: "活动调价" });

for (const [variant, afterVisibility, keepMeta] of [
  ["new_channel", f => { f.channels.push({ id: 9, status: 3, group: "RESERVE" }); }, true],
  ["new_user", f => { f.users.push({ id: 9, username: "new", group: "reserve", role: 100 }); }, false],
  ["new_plan", f => { f.readPlans = () => Response.json({ success: true, data: [{ plan: { upgrade_group: "Reserve", enabled: false } }] }); }, false],
  ["plan_unreadable", f => { f.readPlans = () => Response.json({ success: false }, { status: 403 }); }, false],
  ["catalogue_unreadable", f => { f.readUsers = () => Response.json({ success: false }, { status: 503 }); }, false],
  ["option_drift", f => { f.extraOptions = [{ key: "TopupGroupRatio", value: '{"other":1}' }]; }, false],
  ["ratio_drift", f => { f.base.gold = 9; }, false],
  ["catalogue_ratio_drift", f => {
    f.readPlans = () => {
      f.base.gold = 9;
      return Response.json({ success: true, data: [] });
    };
  }, false],
  ["catalogue_reference_drift", f => {
    f.readPlans = () => {
      f.extraOptions = [{ key: "TopupGroupRatio", value: '{"Reserve":1}' }];
      return Response.json({ success: true, data: [] });
    };
  }, false],
  ["partial_without_keys", f => {
    f.readPlans = () => {
      delete f.base.Reserve;
      return Response.json({ success: true, data: [] });
    };
  }, false],
  ["description_drift", f => { f.usable.gold = " 同时改了说明 "; }, false],
  ["option_unreadable", f => { f.extraOptions = [{ key: "TopupGroupRatio", value: "invalid" }]; }, false],
  ["option_outage", f => { f.read = () => Response.json({ success: false }, { status: 503 }); }, false],
  ["ratio_write_failed", () => {}, false],
]) {
  test(`删除第二步无法继续时保留分组与审计（${variant}）`, async (t) => {
    const fixture = groupPricingFixture(t), { rt } = fixture, name = "Reserve";
    const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
    fixture.base[name] = 2;
    const longDescription = "备".repeat(19999) + "A";
    fixture.usable = { gold: " 主力 ", [name]: variant === "ratio_write_failed" ? `  ${longDescription}𠮷末  ` : " 备用 " };
    const insertMeta = { stationId: "own", namespaceKey, groupName: name, savedDescription: "本地说明", createdByConsole: true, updatedAtMs: 1 };
    if (keepMeta) await store.upsertChannelGroupMeta(insertMeta);
    const { baseHash } = await getGroupPricing(rt);
    const { preview: { previewToken } } = await deleteGroupPricingChannelGroup(rt, { name, baseHash, dryRun: true }, actor);
    fixture.put = (key, replace) => {
      if (key === "GroupRatio") {
        assert.equal(variant, "ratio_write_failed");
        return Response.json({ success: false }, { status: 503 });
      }
      replace();
      afterVisibility(fixture);
      return Response.json({ success: true });
    };
    const callsBefore = fixture.calls.length;
    await assert.rejects(deleteGroupPricingChannelGroup(rt, { name, confirmName: name, baseHash, confirmed: true, previewToken }, actor), error => {
      assert.equal(error.code, "OWN_OPTION_PARTIAL_WRITE");
      assert.equal(error.revision.status, "partial");
      assert.deepEqual(error.revision.changes.map(change => change.applied),
        [variant === "option_outage" ? null : true, variant === "option_outage" ? null : variant === "partial_without_keys"]);
      return true;
    });
    assert.deepEqual(fixture.optionWrites.map(write => write.key), variant === "ratio_write_failed" ? ["UserUsableGroups", "GroupRatio"] : ["UserUsableGroups"]);
    for (const path of ["/api/channel/", "/api/user/", "/api/subscription/admin/plans"]) {
      assert.equal(fixture.calls.slice(callsBefore).filter(([method, url]) => method === "GET" && url === path).length, 2);
    }
    assert.equal(fixture.base[name], variant === "partial_without_keys" ? undefined : 2);
    if (variant === "catalogue_ratio_drift") assert.equal(fixture.base.gold, 9);
    assert.equal(Object.hasOwn(fixture.usable, name), false);
    const meta = await store.getChannelGroupMeta("own", namespaceKey, name);
    if (keepMeta) assert.deepEqual(meta, { ...insertMeta, createdAtMs: 1 });
    else assert.deepEqual([meta.savedDescription, meta.createdByConsole], [variant === "ratio_write_failed" ? longDescription : "备用", false]);
    fixture.read = null;
    const page = await getGroupPricing(rt);
    const group = page.channelGroups.find(group => group.name === name);
    if (variant === "partial_without_keys") {
      assert.equal(group, undefined);
      assert.equal(await store.getChannelGroupMeta("own", namespaceKey, name), null);
      const [cleanup, partial] = await store.listRevisions({ stationId: "own", namespaceKey, channelGroup: name });
      assert.deepEqual([cleanup.actor, cleanup.status, partial.status], ["system", "applied", "partial"]);
      return;
    }
    assert.deepEqual([group.defaultUsable, group.savedDescription], [false, meta.savedDescription]);
    assert.deepEqual(await store.getChannelGroupMeta("own", namespaceKey, name), meta);
    if (variant === "ratio_write_failed") {
      fixture.put = null;
      const { preview } = await deleteGroupPricingChannelGroup(rt, { name, baseHash: page.baseHash, dryRun: true }, actor);
      assert.deepEqual([preview.canDelete, preview.removal.inUserUsableGroups], [true, false]);
      const done = await deleteGroupPricingChannelGroup(rt, { name, confirmName: name, baseHash: preview.baseHash,
        confirmed: true, previewToken: preview.previewToken }, actor);
      assert.equal(done.status, "applied");
      assert.equal(await store.getChannelGroupMeta("own", namespaceKey, name), null);
    }
  });
}

test("重启后的删除审计等到两张表都能读取，先移除本地说明再结案", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture, name = "Reserve";
  const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
  fixture.base[name] = 1.2;
  fixture.usable = { [name]: "备用" };
  const before = { groupRatio: fixture.base, groupGroupRatio: fixture.overrides, userUsableGroupsRaw: fixture.usable };
  const { target, changes } = planChannelGroupDelete({ ...before, name, sellRate: 1 });
  await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey, groupName: name, savedDescription: "备用", updatedAtMs: 1 });
  const pending = await store.createRevision({ stationId: "own", namespaceKey, channelGroup: name, actor: "tester", kind: "delete_channel_group",
    sellRate: 1, sellRateConfigured: false, summary: "删除渠道分组", before, target, changes, createdAtMs: 1 });
  fixture.base = target.groupRatio;
  fixture.usable = null;
  assert.equal((await getGroupPricing(rt)).pendingRevision.id, pending.id);
  assert.equal((await store.getRevision(pending.id)).status, "pending");
  assert.ok(await store.getChannelGroupMeta("own", namespaceKey, name));
  fixture.usable = target.userUsableGroupsRaw;
  const remove = t.mock.method(store, "deleteChannelGroupMeta");
  const settle = store.updateRevision.bind(store);
  t.mock.method(store, "updateRevision", async (...args) => {
    assert.equal(remove.mock.callCount(), 1);
    assert.equal(await store.getChannelGroupMeta("own", namespaceKey, name), null);
    return settle(...args);
  });
  await assert.rejects(deleteGroupPricingChannelGroup(rt, { name, baseHash: "a".repeat(64), dryRun: true }, actor),
    { code: "PRICING_UNRESOLVED_PENDING" });
  assert.equal(remove.mock.callCount(), 0);
  const restarted = { ...rt, _ownChannelsCache: undefined, _ownUsersCache: undefined };
  const recovered = await getGroupPricing(restarted);
  assert.equal(recovered.pendingRevision, null);
  assert.equal(recovered.channelGroups.some(group => group.name === name), false);
  assert.equal((await store.getRevision(pending.id)).status, "applied");
  assert.equal((await store.latestConfirmedDeleteRevisionIds("own", namespaceKey)).get(name), pending.id);
});

test("仅删除倍率也要回读默认可用组才能移除本地说明", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture, name = "Reserve";
  const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
  fixture.base[name] = 1;
  await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey, groupName: name, savedDescription: "备用", updatedAtMs: 1 });
  const { baseHash } = await getGroupPricing(rt);
  const { preview: { previewToken } } = await deleteGroupPricingChannelGroup(rt, { name, baseHash, dryRun: true }, actor);
  fixture.put = (_key, replace) => {
    replace();
    fixture.usable = null;
    return Response.json({ success: true });
  };
  await assert.rejects(deleteGroupPricingChannelGroup(rt, { name, confirmName: name, baseHash, confirmed: true, previewToken }, actor),
    { code: "OWN_OPTION_UNVERIFIED" });
  assert.deepEqual(fixture.optionWrites.map(write => write.key), ["GroupRatio"]);
  assert.ok(await store.getChannelGroupMeta("own", namespaceKey, name));
  assert.equal((await getGroupPricing(rt)).pendingRevision.status, "unverified");
  fixture.usable = {};
  assert.equal((await getGroupPricing(rt)).pendingRevision, null);
  assert.equal(await store.getChannelGroupMeta("own", namespaceKey, name), null);
});

test("定价页只清理主站四处都没有引用的本地说明，清理后重新计算指纹", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture;
  const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey, name = "Orphan";
  fixture.base[name] = 1;
  fixture.usable = { [name]: "旧组", visibility: "" };
  fixture.overrides = { customer: { inner: 0 }, outer: {} };
  fixture.channels.push({ id: 9, status: 3, group: "disabled" }, { id: 10, status: 2, group: "stale-compatible" });
  for (const groupName of [name, "visibility", "inner", "outer", "disabled", "stale-compatible"]) {
    await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey, groupName, savedDescription: "主站说明", updatedAtMs: 1 });
  }
  const oldPage = await getGroupPricing(rt);
  delete fixture.base[name];
  delete fixture.usable[name];
  fixture.channels.splice(-1);
  const current = await getGroupPricing(rt);
  assert.notEqual(current.baseHash, oldPage.baseHash);
  assert.deepEqual((await store.listChannelGroupMeta("own", namespaceKey)).map(row => row.groupName), ["visibility", "inner", "outer", "disabled"]);
  assert.equal(current.channelGroups.some(group => [name, "stale-compatible"].includes(group.name)), false);
  assert.equal((await getGroupPricing(rt)).baseHash, current.baseHash);
});

test("分组部分删除后重试成功，同名重建再由主站删除时可自动清理", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture, name = "Reserve";
  const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
  const create = baseHash => createGroupPricingChannelGroup(rt, { name, baseHash, publicRatio: 2, defaultUsable: true,
    description: "备用说明", confirmed: true }, actor);
  const remove = async baseHash => {
    const { preview } = await deleteGroupPricingChannelGroup(rt, { name, baseHash, dryRun: true }, actor);
    return deleteGroupPricingChannelGroup(rt, { name, confirmName: name, baseHash, confirmed: true, previewToken: preview.previewToken }, actor);
  };
  const created = await create((await getGroupPricing(rt)).baseHash);
  fixture.put = (key, replace) => {
    if (key === "GroupRatio") return Response.json({ success: false }, { status: 503 });
    replace();
    return Response.json({ success: true });
  };
  await assert.rejects(remove(created.data.baseHash), { code: "OWN_OPTION_PARTIAL_WRITE" });
  assert.deepEqual(await store.unsettledDeletedChannelGroups("own", namespaceKey), new Set([name]));
  fixture.put = null;
  const retry = await remove((await getGroupPricing(rt)).baseHash);
  assert.equal(retry.revision.status, "applied");
  await create(retry.data.baseHash);
  delete fixture.base[name];
  delete fixture.usable[name];
  const page = await getGroupPricing(rt);
  assert.equal(page.channelGroups.some(group => group.name === name), false);
  assert.equal(await store.getChannelGroupMeta("own", namespaceKey, name), null);
  const [cleanup] = await store.listRevisions({ stationId: "own", namespaceKey, channelGroup: name });
  assert.deepEqual([cleanup.kind, cleanup.actor, cleanup.status], ["delete_channel_group", "system", "applied"]);
});

test("普通说明编辑和失败的删除都保留先前部分删除的本地说明", async (t) => {
  const { rt } = groupPricingFixture(t), name = "Reserve";
  const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
  await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey, groupName: name, savedDescription: "原说明", updatedAtMs: 1 });
  const input = { stationId: "own", namespaceKey, channelGroup: name, actor: "tester", kind: "delete_channel_group",
    sellRate: 1, sellRateConfigured: false, summary: "删除渠道分组", before: {}, target: {},
    changes: [{ target: "channel_group_delete_ratio", applied: false }], createdAtMs: 1 };
  await store.createRevision({ ...input, status: "partial" });
  const page = await getGroupPricing(rt);
  const edited = await updateGroupPricingChannelGroupVisibility(rt, { name, baseHash: page.baseHash, defaultUsable: false,
    description: "改过的说明", confirmed: true }, actor);
  assert.equal(edited.localOnly, true);
  const failed = await store.createRevision({ ...input, status: "failed", createdAtMs: 2 });
  const refreshed = await getGroupPricing(rt);
  assert.equal(refreshed.channelGroups.find(group => group.name === name).savedDescription, "改过的说明");
  assert.equal(await store.latestGroupRevisionId("own", namespaceKey, name), failed.id);
});

for (const [variant, prepare] of [
  ["user_reference", fixture => { fixture.users.push({ id: 71, role: 100, username: "member", group: "RESERVE" }); }],
  ["ratio_added_during_refresh", fixture => {
    fixture.readChannels = () => {
      fixture.base.Reserve = 2;
      return Response.json({ success: true, data: { items: fixture.channels, total: fixture.channels.length } });
    };
  }],
  ["user_catalogue_incomplete", fixture => {
    fixture.readUsers = () => Response.json({ success: true, data: { items: fixture.users, total: fixture.users.length + 1 } });
  }],
  ["channel_catalogue_failed_without_cache", fixture => {
    fixture.readChannels = () => Response.json({ success: false }, { status: 503 });
  }],
  ["subscription_catalogue_incomplete", fixture => {
    fixture.readPlans = () => Response.json({ success: true, data: { items: [], total: 1 } });
  }],
  ["malformed_delete_references", fixture => {
    fixture.extraOptions = [{ key: "TopupGroupRatio", value: "invalid" }];
  }],
]) {
  test(`定价页在有引用、选项变化或目录没读全时保留本地说明（${variant}）`, async (t) => {
    const fixture = groupPricingFixture(t), { rt } = fixture, name = "Reserve";
    const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
    const meta = await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey, groupName: name, savedDescription: "备用", updatedAtMs: 1 });
    prepare(fixture);
    const page = await getGroupPricing(rt);
    const group = page.channelGroups.find(group => group.name === name);
    assert.equal(group.savedDescription, meta.savedDescription);
    assert.equal(group.inGroupRatio, variant === "ratio_added_during_refresh");
    if (variant === "ratio_added_during_refresh") assert.equal(group.publicRatio, 2);
    assert.deepEqual(await store.getChannelGroupMeta("own", namespaceKey, name), meta);
    assert.deepEqual(await store.listRevisions({ stationId: "own", namespaceKey, channelGroup: name }), []);
    assert.deepEqual(fixture.optionWrites, []);
  });
}

for (const sellRate of [1000000, 1e-7]) {
  test(`售价不在审计可记录范围时仍返回定价页和本地说明（${sellRate}）`, async (t) => {
    const { rt, calls } = groupPricingFixture(t, { sellRate }), name = "Reserve";
    const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
    await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey, groupName: name, savedDescription: "备用", updatedAtMs: 1 });
    const page = await getGroupPricing(rt);
    assert.equal(page.own.sellRate, sellRate);
    assert.equal(page.channelGroups.find(group => group.name === name).savedDescription, "备用");
    assert.equal(await store.latestGroupRevisionId("own", namespaceKey, name), null);
    assert.ok(calls.every(([, path]) => path !== "/api/user/" && path !== "/api/subscription/admin/plans"));
    assert.equal(calls.filter(([, path]) => path === "/api/option/").length, 1);
  });
}

test("仅本地说明或格式异常的默认可用组不能用于保存首次公开价", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture, name = "Reserve";
  const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
  await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey, groupName: name, savedDescription: "备用", updatedAtMs: 1 });
  fixture.readPlans = () => Response.json({ success: false }, { status: 503 });
  for (const usable of [{}, { [name]: 1 }]) {
    fixture.usable = usable;
    const { baseHash } = await getGroupPricing(rt);
    await assert.rejects(applyGroupPricing(rt, { baseHash, channelGroup: name, publicChange: { action: "set", ratio: 1 } }, actor),
      { code: "PRICING_INVALID_INPUT", message: "找不到要修改的渠道分组" });
  }
  assert.deepEqual(fixture.optionWrites, []);
});

test("页面、写回与历史共用冻结的折算和字段，旧预览并发提交只写一次", async (t) => {
  const { rt, calls } = groupPricingFixture(t);
  const original = await getGroupPricing(rt);
  assert.deepEqual([original.own.sellRate, original.own.sellRateConfigured], [1, false]);
  assert.deepEqual(original.userGroups.find(group => group.name === "alice"), { name: "alice", activeUsers: 1, totalUsers: 2, sampleUsers: ["a", "b"] });
  assert.deepEqual(original.aliasKeysPresent, ["group_ratio_setting.group_ratio"]);
  assert.equal(original.channelGroups.find(group => group.name === "silver").publicRatio, 1);
  const input = applyInput(original.baseHash);
  const a = applyGroupPricing(rt, input, actor), b = applyGroupPricing(rt, input, actor);
  const [{ status, revision, data }] = await Promise.all([a, assert.rejects(b, { code: "PRICING_STALE" })]);
  assert.equal(status, "applied");
  assert.deepEqual(revision.changes.map(change => change.applied), [true, true]);
  assert.equal(revision.sellRate, 1);
  assert.equal(revision.sellRateConfigured, false);
  assert.match(revision.summary, /活动调价/);
  assert.equal(data.channelGroups.find(group => group.name === "gold").publicPriceCny, 2);
  assert.equal(calls.filter(([method]) => method === "PUT").length, 2);
  assert.ok(calls.every(([, path]) => ["/api/user/self", "/api/option/", "/api/channel/"].includes(path)));
  assert.equal(rt._userGroups.ratios, undefined);
  assert.ok(rt._userGroups.entries.has("usage"));
  const history = await listGroupPricingRevisions(rt, {});
  assert.deepEqual(history, { revisions: [revision], hasMore: false });
  assert.doesNotMatch(JSON.stringify({ data, history }), /fixture-secret|never-share|groupGroupRatio/);
});

test("第二次写回失败时记录实际叶子，预览及回滚只恢复确认写入的条目", async (t) => {
  const fixture = groupPricingFixture(t);
  const { rt } = fixture, original = await getGroupPricing(rt);
  const keys = [];
  fixture.put = (key, replace) => {
    keys.push(key);
    if (key === "GroupRatio") throw new Error("connection dropped");
    replace();
    return Response.json({ success: true });
  };
  let revision;
  await assert.rejects(applyGroupPricing(rt, applyInput(original.baseHash), actor), error => {
    assert.equal(error.code, "OWN_OPTION_PARTIAL_WRITE");
    revision = error.revision;
    assert.deepEqual(revision.changes.map(change => change.applied), [false, true]);
    return true;
  });
  assert.deepEqual(keys, ["GroupGroupRatio", "GroupRatio"]);
  fixture.overrides.bob.other = 0.25;
  const current = await getGroupPricing(rt);
  const request = { revisionId: revision.id, baseHash: current.baseHash };
  const { preview } = await rollbackGroupPricing(rt, { ...request, dryRun: true }, actor);
  assert.deepEqual(preview.changes.map(change => [change.userGroup, change.afterRatio]), [["alice", 1.4]]);
  const reverted = await rollbackGroupPricing(rt, request, actor);
  assert.equal(reverted.revision.sourceRevisionId, revision.id);
  assert.equal(reverted.revision.kind, "rollback");
  assert.equal(fixture.overrides.bob.other, 0.25);
  assert.equal(fixture.overrides.alice.gold, 1.4);
  assert.equal(fixture.base.gold, 1.6);
});

test("崩溃遗留记录和回读失败可核定，无法确认时挂起新的写入", async (t) => {
  const fixture = groupPricingFixture(t);
  const { rt } = fixture, original = await getGroupPricing(rt);
  let record;
  fixture.put = (_key, replace) => {
    replace();
    fixture.read = () => Response.json({ success: false }, { status: 503 });
    throw new Error("reply timed out");
  };
  await assert.rejects(applyGroupPricing(rt, applyInput(original.baseHash), actor), error => {
    assert.equal(error.code, "OWN_OPTION_UNVERIFIED");
    record = error.revision;
    return true;
  });
  assert.equal(record.status, "unverified");
  await assert.rejects(applyGroupPricing(rt, applyInput(original.baseHash), actor), error => {
    assert.equal(error.code, "PRICING_UNRESOLVED_PENDING");
    assert.equal(error.pendingRevision.id, record.id);
    return true;
  });
  const revisionStore = rt._groupPricingStore;
  const row = await revisionStore.getRevision(record.id);
  await revisionStore.updateRevision(row.id, { ...row, status: "pending" });
  fixture.read = null;
  assert.equal((await listGroupPricingRevisions(rt, {})).revisions[0].status, "partial");
  await revisionStore.updateRevision(row.id, { ...row, status: "pending" });
  const recovered = await getGroupPricing(rt);
  assert.equal(recovered.pendingRevision, null);
  assert.equal((await revisionStore.getRevision(record.id)).status, "partial");
});

test("改售价系数或账号会使预览失效，跨来源历史和回滚不可见", async (t) => {
  const fixture = groupPricingFixture(t), { rt, station } = fixture;
  const original = await getGroupPricing(rt);
  station.cnyPerUsd = 1;
  await assert.rejects(applyGroupPricing(rt, applyInput(original.baseHash), actor), { code: "PRICING_STALE" });
  const updated = await getGroupPricing(rt);
  const { revision } = await applyGroupPricing(rt, applyInput(updated.baseHash), actor);
  ++fixture.accountId;
  const another = await getGroupPricing(rt);
  assert.notEqual(another.own.namespaceKey, original.own.namespaceKey);
  assert.deepEqual(await listGroupPricingRevisions(rt, {}), { revisions: [], hasMore: false });
  await assert.rejects(rollbackGroupPricing(rt, { revisionId: revision.id, baseHash: another.baseHash }, actor), { code: "PRICING_INVALID_INPUT" });
});

test("成本只读当前对账缓存，区分按量、固定采购、未绑定和过期", async (t) => {
  const fixture = groupPricingFixture(t, { sellRate: 1 });
  const { rt } = fixture, original = await getGroupPricing(rt);
  const usage = { id: "usage", name: "按量", type: "sub2api", baseUrl: "https://upstream.example", cnyPerUsd: 2, accessToken: "up" };
  const fixed = { ...usage, id: "fixed", fixedPurchases: [{ amount: 10 }] };
  const metadata = { platform: "sub2api", accountId: "20", tokens: [{ id: 5, status: 1, group: "8" }], keyGroupRatios: { 8: 0.75 }, readAt: Date.now() };
  rt.store.data.stations.push(usage, fixed);
  rt.onboardingSource = { inspectSource: () => ({ status: "confirmed" }) };
  const rules = [usage, fixed].map((station, i) => ({ ownStationId: "own", ownSource: original.own, enabled: true,
    upstreamStationId: station.id, tokenId: 5, timezone: "Asia/Shanghai", canonicalKey: canonicalBillingKey(station, metadata, 5), channels: [{ channelId: i + 1 }] }));
  rt.reconciliation = createReconciliationModule(rt, { repository: { listRules: async () => rules } });
  // 先模拟对账轮询已持有的缓存，不给定价页任何访问上游的机会。
  const { stationBusinessVersion } = await import("../db/store.js");
  const { createHash } = await import("node:crypto");
  const credential = createHash("sha256").update(JSON.stringify([usage.baseUrl, usage.accessToken, "", stationBusinessVersion(usage),
    usage.type, "", null, "", "", ""])).digest("hex");
  const entry = { credential, at: Date.now(), value: metadata };
  rt._reconciliationMetadataCache.set(`${usage.id}:Asia/Shanghai`, entry);
  const view = await getGroupPricing(rt);
  const { cost, belowCostCount } = view.channelGroups.find(group => group.name === "gold");
  assert.deepEqual([cost.minCny, cost.maxCny, cost.knownChannels, cost.fixedChannels, cost.missingChannels, belowCostCount], [1.5, 1.5, 1, 1, 1, 2]);
  assert.deepEqual(cost.sources.map(source => source.kind), ["usage", "fixed", "unknown"]);
  usage.procurement = { currency: "USD", mode: "daily", ratio: 1, recharges: [] };
  const prices = async () => (await getGroupPricing(rt, { costs: "1" })).channelGroups.find(group => group.name === "gold");
  rt.store.setExchangeRates([]);
  assert.equal((await prices()).cost.maxCny, null);
  rt.store.setExchangeRates([{ day: "2026-01-01", rate: 7.2 }]);
  const high = await prices();
  assert.equal(high.cost.maxCny, 5.4);
  assert.equal(high.belowCostCount, 3);
  rt.store.setExchangeRates([{ day: "2026-01-02", rate: 1.5 }]);
  assert.equal((await prices()).belowCostCount, 0);
  assert.equal(fixture.base.gold, 1.6);
  entry.at -= 6 * 60000;
  const old = (await getGroupPricing(rt)).channelGroups.find(group => group.name === "gold").cost;
  assert.deepEqual([old.minCny, old.missingChannels], [null, 2]);
});

test("主站写权限和令牌失败按业务码处理，不转成控制台登录错误", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture;
  const view = await getGroupPricing(rt), input = applyInput(view.baseHash);
  fixture.put = () => Response.json({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: "The token lacks permission: option:write" }, { status: 403 });
  await assert.rejects(applyGroupPricing(rt, input, actor), error => {
    assert.deepEqual(groupPricingErrorResponse(error), { status: 403, body: { error: "没有权限修改主站价格", code: "OWN_OPTION_WRITE_DENIED", reason: "scope", scope: "option:write" } });
    return true;
  });
  fixture.put = () => Response.json({ success: false }, { status: 401 });
  await assert.rejects(applyGroupPricing(rt, input, actor), error => {
    const { status, body } = groupPricingErrorResponse(error);
    assert.equal(status, 502);
    assert.equal(body.code, "OWN_OPTION_WRITE_FAILED");
    assert.equal(body.revision.status, "unchanged");
    return true;
  });
});

test("过滤客户用户组占位并透出 UserUsableGroups 分组描述，不漏有启用渠道或有专属价的隐藏分组", async (t) => {
  const fixture = groupPricingFixture(t);
  fixture.base = {
    gold: 1.6,
    alice: 10,
    zhangzhou: 10,
    orphan_client: 10,
    standby: 2.2,
    hidden_active: 1.5,
    hidden_override: 2.8,
  };
  fixture.overrides = {
    alice: { gold: 1.4, hidden_override: 2.4 },
    zhangzhou: { gold: 1.5 },
  };
  fixture.channels = [
    { id: 1, name: "渠道甲", status: 1, group: "gold,hidden_active" },
  ];
  fixture.usable = {
    gold: "主力黄金渠道",
    standby: "备用渠道，暂未开通道",
    zhangzhou: "",
  };
  const view = await getGroupPricing(fixture.rt);
  const names = view.channelGroups.map(g => g.name);
  assert.deepEqual(names, ["gold", "hidden_active", "hidden_override", "standby"]);
  assert.equal(view.channelGroups.find(g => g.name === "gold").description, "主力黄金渠道");
  assert.equal(view.channelGroups.find(g => g.name === "standby").description, "备用渠道，暂未开通道");
  assert.equal(view.channelGroups.find(g => g.name === "hidden_active").description, null);
});

const channelGroupInput = (baseHash, fields = {}) => ({ baseHash, name: " Reserve ", publicRatio: 1.75,
  description: " 备用渠道 ", defaultUsable: true, confirmed: true, ...fields });

test("渠道建组先确认公开价，原样保留其他说明，并登记隐藏空组", async (t) => {
  const fixture = groupPricingFixture(t), { rt, calls, optionWrites } = fixture;
  fixture.usable = { gold: "  两侧留空  " };
  fixture.base.customer = 2;
  rt._userOpsDirectory.users.push({ role: 1, group: "customer", status: 1, username: "customer" });
  const initial = await getGroupPricing(rt);
  calls.length = 0;
  const visible = await createGroupPricingChannelGroup(rt, channelGroupInput(initial.baseHash, { publicRatio: 1.7500001 }), actor);
  assert.deepEqual(calls.filter(([, path]) => path === "/api/option/").map(([method]) => method), ["GET", "PUT", "GET", "PUT", "GET"]);
  assert.deepEqual(optionWrites.map(write => write.key), ["GroupRatio", "UserUsableGroups"]);
  assert.deepEqual(fixture.usable, { gold: "  两侧留空  ", Reserve: "备用渠道" });
  assert.equal(fixture.base.Reserve, 1.75);
  assert.equal(visible.revision.kind, "create_channel_group");
  assert.deepEqual(visible.revision.changes.map(change => [change.target, change.applied]),
    [["channel_group_create", true], ["channel_group_visibility", true]]);
  assert.equal(rt._userGroups.ratios, undefined);
  const hidden = await createGroupPricingChannelGroup(rt, channelGroupInput(visible.data.baseHash,
    { name: "Hidden", description: "自用说明", defaultUsable: false }), actor);
  assert.deepEqual(optionWrites.map(write => write.key), ["GroupRatio", "UserUsableGroups", "GroupRatio"]);
  assert.deepEqual(hidden.revision.changes.map(change => change.target), ["channel_group_create"]);
  const page = await getGroupPricing(rt);
  assert.equal(page.channelGroups.some(group => group.name === "customer"), false);
  const { description, upstreamDescription, savedDescription, managedByConsole, defaultUsable, channelCount, disabledChannelCount } =
    page.channelGroups.find(group => group.name === "Hidden");
  assert.deepEqual([description, upstreamDescription, savedDescription, managedByConsole, defaultUsable, channelCount, disabledChannelCount],
    ["自用说明", null, "自用说明", true, false, 0, 0]);
});

test("渠道组名称检查停用目录、全角色用户及分组配置，并单独展示停用数和可用规则数", async (t) => {
  const fixture = groupPricingFixture(t), { rt, optionWrites } = fixture;
  fixture.base.manual = 2;
  fixture.usable.gold = "黄金";
  fixture.usable.listed = "占用";
  fixture.channels.at(-1).group = "gold,manual";
  fixture.channels.push({ id: 5, name: "自动停用", status: 3, group: "gold,stopped" });
  fixture.extraOptions = [{ key: "AutoGroups", value: '["gold","fallback"]' },
    { key: "group_ratio_setting.group_special_usable_group", value: JSON.stringify({
      vip: { "+:gold": "特价", "-:removed": "", plain: "可用" }, team: ["-:gold", "+:added"],
    }) }];
  rt.reconciliation = { cachedGroupPricingSources: () => new Map([
    [1, { kind: "usage", costCny: 2 }], [4, { kind: "usage", costCny: 30 }], [5, { kind: "usage", costCny: 100 }],
  ]) };
  const page = await getGroupPricing(rt);
  const gold = page.channelGroups.find(group => group.name === "gold");
  assert.deepEqual([gold.channelCount, gold.disabledChannelCount, gold.cost.totalChannels, gold.cost.maxCny,
    gold.inAutoGroups, gold.specialUsableRuleCount], [3, 2, 3, 2, true, 2]);
  assert.deepEqual(["manual", "stopped"].map(name => {
    const group = page.channelGroups.find(group => group.name === name);
    return [group.inGroupRatio, group.channelCount, group.disabledChannelCount, group.cost.totalChannels];
  }), [[true, 0, 1, 0], [false, 0, 1, 0]]);
  for (const name of ["manual", "MANUAL", "stopped", "STOPPED", "vip", "team", "removed", "plain", "added", "fallback", "gold", "Gold",
    "listed", "bob", "other", "admin-only"]) {
    await assert.rejects(createGroupPricingChannelGroup(rt, channelGroupInput(page.baseHash, { name }), actor), { code: "PRICING_GROUP_EXISTS" });
  }
  assert.deepEqual(optionWrites, []);
  fixture.readUsers = () => Response.json({ success: false }, { status: 502 });
  await assert.rejects(createGroupPricingChannelGroup(rt, channelGroupInput(page.baseHash), actor), { code: "PRICING_CATALOGUE_UNAVAILABLE" });
});

test("渠道建组读取最新全角色目录，不用旧缓存，目录账号变化时停止写入", async (t) => {
  const fixture = groupPricingFixture(t), { rt, calls, optionWrites } = fixture;
  const { baseHash } = await getGroupPricing(rt);
  fixture.users.push({ id: 25, username: "new-admin", role: 100, group: "Reserve" });
  assert.equal(rt._ownUsersCache.list.some(user => user.group === "Reserve"), false);
  const request = channelGroupInput(baseHash);
  await assert.rejects(createGroupPricingChannelGroup(rt, request, actor), { code: "PRICING_GROUP_EXISTS" });
  assert.deepEqual(calls.filter(([, path]) => path === "/api/user/"), [["GET", "/api/user/"]]);
  assert.equal(rt._ownUsersCache.list.some(user => user.group === "Reserve"), true);

  fixture.users.pop();
  let selfReads = 0;
  fixture.readSelf = () => Response.json({ success: true, data: { id: ++selfReads === 1 ? fixture.accountId : 20 } });
  await assert.rejects(createGroupPricingChannelGroup(rt, request, actor), { code: "PRICING_CATALOGUE_UNAVAILABLE" });
  assert.equal(selfReads, 2);
  assert.deepEqual(optionWrites, []);
});

test("真实倍率别名即使与主键相等，也会阻止改写对应主键", async (t) => {
  const fixture = groupPricingFixture(t), { rt, optionWrites } = fixture;
  fixture.ratioAlias = { ...fixture.base };
  const page = await getGroupPricing(rt);
  await assert.rejects(createGroupPricingChannelGroup(rt, channelGroupInput(page.baseHash), actor), { code: "GROUP_RATIO_MALFORMED" });
  await assert.rejects(applyGroupPricing(rt, applyInput(page.baseHash), actor), { code: "GROUP_RATIO_MALFORMED" });
  await assert.rejects(createGroupPricingCustomerGroup(rt, createInput(page.baseHash), actor), { code: "GROUP_RATIO_MALFORMED" });
  assert.deepEqual(optionWrites, []);
  assert.deepEqual(await listGroupPricingRevisions(rt, {}), { revisions: [], hasMore: false });
  await updateGroupPricingChannelGroupVisibility(rt, channelGroupInput(page.baseHash, { name: "gold" }), actor);
  assert.deepEqual(optionWrites.map(write => write.key), ["UserUsableGroups"]);
});

for (const failure of ["second-write", "visibility-drift", "ratio-drift", "new-ratio-drift", "customer-price-drift",
  "auto-drift", "special-rule-drift", "invalid-special-rule"]) {
  test(`渠道组第一步确认后仍保存说明，第二步失败或前置条件变化记 partial (${failure})`, async (t) => {
    const fixture = groupPricingFixture(t), { rt, optionWrites } = fixture;
    fixture.usable = { gold: " 主力 " };
    fixture.put = (key, replace) => {
      if (key === "UserUsableGroups") return Response.json({ success: false }, { status: 502 });
      replace();
      if (failure === "visibility-drift") fixture.usable.gold = " 首段后改动 ";
      if (failure === "ratio-drift") fixture.base.gold = 9;
      if (failure === "new-ratio-drift") fixture.base.Reserve = 9;
      if (failure === "customer-price-drift") fixture.overrides.alice.Reserve = 3;
      if (failure === "auto-drift") fixture.extraOptions = [{ key: "AutoGroups", value: '["Reserve"]' }];
      if (failure === "special-rule-drift" || failure === "invalid-special-rule") {
        fixture.extraOptions = [{ key: "group_ratio_setting.group_special_usable_group", value: failure === "special-rule-drift"
          ? '{"vip":{"+:Reserve":"说明"}}' : '{"vip":3}' }];
      }
      return Response.json({ success: true });
    };
    const initial = await getGroupPricing(rt);
    await assert.rejects(createGroupPricingChannelGroup(rt, channelGroupInput(initial.baseHash), actor), error => {
      assert.equal(error.code, "OWN_OPTION_PARTIAL_WRITE");
      assert.equal(error.revision.status, "partial");
      assert.deepEqual(error.revision.changes.map(change => change.applied), [failure !== "new-ratio-drift", false]);
      return true;
    });
    assert.deepEqual(optionWrites.map(write => write.key), failure === "second-write" ? ["GroupRatio", "UserUsableGroups"] : ["GroupRatio"]);
    if (failure === "invalid-special-rule") fixture.extraOptions = [];
    const page = await getGroupPricing(rt);
    const group = page.channelGroups.find(group => group.name === "Reserve");
    assert.deepEqual([group.savedDescription, group.defaultUsable, group.managedByConsole], ["备用渠道", false, true]);
    fixture.put = null;
    const completed = await updateGroupPricingChannelGroupVisibility(rt, channelGroupInput(page.baseHash), actor);
    assert.equal(completed.revision.kind, "channel_visibility");
    assert.equal(fixture.usable.Reserve, "备用渠道");
    assert.equal(fixture.usable.gold, failure === "visibility-drift" ? " 首段后改动 " : " 主力 ");
  });
}

test("渠道组回读恢复审计时补存说明，隐藏建组恢复只返回保留组", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture;
  const initial = await getGroupPricing(rt);
  fixture.put = (_key, replace) => {
    replace();
    fixture.read = () => Response.json({ success: false }, { status: 503 });
    return Response.json({ success: true });
  };
  let revisionId;
  await assert.rejects(createGroupPricingChannelGroup(rt, channelGroupInput(initial.baseHash, { defaultUsable: false }), actor), error => {
    assert.equal(error.code, "OWN_OPTION_UNVERIFIED");
    revisionId = error.revision.id;
    return true;
  });
  fixture.read = null;
  const page = await getGroupPricing(rt);
  assert.equal(page.pendingRevision, null);
  assert.equal(page.channelGroups.find(group => group.name === "Reserve").savedDescription, "备用渠道");
  assert.equal((await listGroupPricingRevisions(rt, {})).revisions[0].status, "applied");
  const writes = fixture.optionWrites.length;
  const undo = await rollbackGroupPricing(rt, { revisionId, baseHash: page.baseHash }, actor);
  assert.deepEqual([undo.retainedChannelGroups, undo.revision], [["Reserve"], null]);
  assert.equal(fixture.optionWrites.length, writes);
  assert.equal(fixture.base.Reserve, 1.75);
});

test("客户批次只写一次，校验当前用户组与每个渠道，允许恢复仅该客户存在的专属价", async (t) => {
  const fixture = groupPricingFixture(t);
  const { rt } = fixture;
  fixture.overrides.alice.archived = 2;
  rt._userOpsDirectory.users.push({ group: "directory-only", username: "d", status: 1, role: 1 });
  const { baseHash } = await getGroupPricing(rt);
  const input = { baseHash, userGroup: "alice", changes: [{ channelGroup: "silver", action: "set", ratio: 1.7 },
    { channelGroup: "archived", action: "remove" }], note: "客户沟通调整" };
  for (const invalid of [{ ...input, channelGroup: "gold" }, { ...input, userGroup: "new" }, { baseHash },
    { ...input, changes: [{ channelGroup: "other", action: "remove" }] }, { ...input, changes: [] }]) {
    await assert.rejects(async () => applyGroupPricing(rt, invalid, actor), { code: "PRICING_INVALID_INPUT" });
  }
  const keys = [];
  fixture.put = (key, replace) => { keys.push(key); replace(); return Response.json({ success: true }); };
  const { revision, data } = await applyGroupPricing(rt, input, actor);
  assert.deepEqual(keys, ["GroupGroupRatio"]);
  assert.deepEqual(fixture.base, { gold: 1.6, legacy: 0 });
  assert.deepEqual(fixture.overrides.alice, { gold: 1.4, silver: 1.7 });
  assert.deepEqual(fixture.overrides.bob, { other: 0 });
  assert.equal(revision.channelGroup, null);
  assert.equal(revision.summary, "修改「alice」的 2 项专属价。客户沟通调整");
  assert.deepEqual(revision.changes.map(c => [c.channelGroup, c.applied]), [["silver", true], ["archived", true]]);
  await assert.rejects(applyGroupPricing(rt, input, actor), { code: "PRICING_STALE" });
  const added = await applyGroupPricing(rt, { ...input, baseHash: data.baseHash, userGroup: "directory-only", changes: [input.changes[0]] }, actor);
  assert.equal(added.revision.changes[0].userGroup, "directory-only");
});

test("客户批次部分回读后只回滚已确认的一项，回退记录保留跨组表头", async (t) => {
  const fixture = groupPricingFixture(t);
  const { rt } = fixture;
  const { baseHash } = await getGroupPricing(rt);
  fixture.put = () => {
    fixture.overrides.alice.silver = 1.7;
    return Response.json({ success: true });
  };
  const changes = [{ channelGroup: "silver", action: "set", ratio: 1.7 }, { channelGroup: "gold", action: "remove" }];
  let revision;
  await assert.rejects(applyGroupPricing(rt, { baseHash, userGroup: "alice", changes }, actor), error => {
    assert.equal(error.code, "OWN_OPTION_PARTIAL_WRITE");
    revision = error.revision;
    assert.deepEqual(revision.changes.map(change => change.applied), [true, false]);
    return true;
  });
  fixture.put = null;
  fixture.overrides.alice.gold = 1.42;
  const current = await getGroupPricing(rt), input = { revisionId: revision.id, baseHash: current.baseHash };
  const { preview } = await rollbackGroupPricing(rt, { ...input, dryRun: true }, actor);
  assert.equal(preview.channelGroup, null);
  assert.deepEqual(preview.changes.map(c => [c.channelGroup, c.afterRatio]), [["silver", null]]);
  const result = await rollbackGroupPricing(rt, input, actor);
  assert.equal(result.revision.channelGroup, null);
  assert.equal(result.revision.sourceRevisionId, revision.id);
  assert.deepEqual(fixture.overrides.alice, { gold: 1.42 });
});

const createInput = (baseHash) => ({ baseHash, userGroup: " Customer ", registerRatio: 0.5, confirmed: true, floorCny: 1,
  changes: [{ channelGroup: "gold", action: "set", ratio: 1.3 }, { channelGroup: "silver", action: "set", ratio: 1.4 }] });

test("建组检查完整目录和可用分组，确认两段写入的顺序，回滚保留注册键", async (t) => {
  const fixture = groupPricingFixture(t), { rt, calls } = fixture;
  fixture.usable = { usable: "可选" };
  const input = createInput((await getGroupPricing(rt)).baseHash);
  for (const userGroup of ["gold", "bob", "other", "usable", "silver", "admin-only"]) {
    await assert.rejects(createGroupPricingCustomerGroup(rt, { ...input, userGroup }, actor), { code: "PRICING_GROUP_EXISTS" });
  }
  const cachedAt = rt._ownUsersCache.startedAt;
  rt._ownUsersCache.startedAt -= 11 * 60000;
  await assert.rejects(createGroupPricingCustomerGroup(rt, input, actor), { code: "PRICING_CATALOGUE_UNAVAILABLE" });
  rt._ownUsersCache.startedAt = cachedAt;
  fixture.usable = null;
  await assert.rejects(createGroupPricingCustomerGroup(rt, input, actor), { code: "GROUP_RATIO_MALFORMED" });
  fixture.usable = { usable: "可选" };
  for (const userGroup of ["auto", "default", "a,b", "a\tb", "新".repeat(65)]) {
    assert.throws(() => createGroupPricingCustomerGroup(rt, { ...input, userGroup }, actor), { code: "PRICING_INVALID_INPUT" });
  }
  for (const changes of [[{ channelGroup: "legacy", action: "set", ratio: 2 }], [{ channelGroup: "gold", action: "remove" }],
    [input.changes[0], input.changes[0]]]) {
    await assert.rejects(createGroupPricingCustomerGroup(rt, { ...input, changes }, actor), { code: "PRICING_INVALID_INPUT" });
  }
  for (const extra of [{ createUserGroup: false }, { registerRatio: 10 }]) {
    assert.throws(() => applyGroupPricing(rt, { ...applyInput(input.baseHash), ...extra }, actor), { code: "PRICING_INVALID_INPUT" });
  }
  assert.equal(calls.some(([method]) => method === "PUT"), false);
  calls.length = 0;
  const result = await createGroupPricingCustomerGroup(rt, input, actor);
  assert.deepEqual(calls, [["GET", "/api/user/self"], ["GET", "/api/channel/"], ["GET", "/api/option/"], ["PUT", "/api/option/"], ["GET", "/api/option/"],
    ["PUT", "/api/option/"], ["GET", "/api/option/"]]);
  assert.equal(result.revision.channelGroup, null);
  assert.deepEqual(fixture.overrides.Customer, { gold: 1.3, silver: 1.4 });
  assert.equal(fixture.base.Customer, 0.5);
  const undo = { revisionId: result.revision.id, baseHash: result.data.baseHash };
  const { preview } = await rollbackGroupPricing(rt, { ...undo, dryRun: true }, actor);
  assert.deepEqual(preview.retainedUserGroups, ["Customer"]);
  assert.deepEqual(preview.changes.map(change => change.target), ["override", "override"]);
  const rolledBack = await rollbackGroupPricing(rt, undo, actor);
  assert.deepEqual(rolledBack.retainedUserGroups, ["Customer"]);
  assert.equal(fixture.base.Customer, 0.5);
  assert.equal(fixture.overrides.Customer, undefined);
  const store = rt._groupPricingStore;
  const row = await store.getRevision(result.revision.id);
  await store.updateRevision(row.id, { ...row, changes: row.changes.map(change => ({ ...change, applied: change.target === "user_group_register" })) });
  const emptyUndo = { revisionId: row.id, baseHash: rolledBack.data.baseHash };
  assert.deepEqual((await rollbackGroupPricing(rt, { ...emptyUndo, dryRun: true }, actor)).preview,
    { revisionId: row.id, channelGroup: null, changes: [], conflicts: [], retainedUserGroups: ["Customer"] });
  await assert.rejects(rollbackGroupPricing(rt, emptyUndo, actor), { code: "PRICING_INVALID_INPUT" });
});

test("建组在首段回读发现公开价并发修改时停下，审计只认已写的专属价", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture;
  const input = createInput((await getGroupPricing(rt)).baseHash);
  const writes = [];
  fixture.put = async (key, replace) => {
    writes.push(key);
    replace();
    fixture.base.gold = 9;
    return Response.json({ success: true });
  };
  await assert.rejects(createGroupPricingCustomerGroup(rt, input, actor), error => {
    assert.equal(error.code, "OWN_OPTION_PARTIAL_WRITE");
    assert.deepEqual(error.revision.changes.map(change => change.applied), [true, true, false]);
    return true;
  });
  assert.deepEqual(writes, ["GroupGroupRatio"]);
  assert.equal(fixture.base.Customer, undefined);
});

test("建组首段收到错误即停止注册，即使回读显示专属价已写入", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture;
  const input = createInput((await getGroupPricing(rt)).baseHash);
  const writes = [];
  fixture.put = (key, replace) => {
    writes.push(key);
    replace();
    return Response.json({ success: false }, { status: 502 });
  };
  await assert.rejects(createGroupPricingCustomerGroup(rt, input, actor), { code: "OWN_OPTION_PARTIAL_WRITE" });
  assert.deepEqual(writes, ["GroupGroupRatio"]);
  assert.equal(fixture.base.Customer, undefined);
});

test("建组拒绝旧来源用户目录，并在刷新渠道后重验倍率和新启用的同名渠道", async (t) => {
  const fixture = groupPricingFixture(t), { rt, calls } = fixture;
  const input = createInput((await getGroupPricing(rt)).baseHash);
  fixture.accountId++;
  const other = createInput((await getGroupPricing(rt)).baseHash);
  await assert.rejects(createGroupPricingCustomerGroup(rt, other, actor), { code: "PRICING_CATALOGUE_UNAVAILABLE" });
  fixture.accountId--;
  const channelResponse = () => Response.json({ success: true, data: { items: fixture.channels, total: fixture.channels.length } });
  fixture.readChannels = () => {
    fixture.base.gold = 9;
    return channelResponse();
  };
  await assert.rejects(createGroupPricingCustomerGroup(rt, input, actor), { code: "PRICING_STALE" });
  fixture.base.gold = 1.6;
  fixture.readChannels = null;
  fixture.channels.push({ id: 5, name: "新启用渠道", status: 1, group: "Customer" });
  await assert.rejects(createGroupPricingCustomerGroup(rt, input, actor), { code: "PRICING_GROUP_EXISTS" });
  assert.ok(calls.every(([method]) => method === "GET"));
});

test("中间回读发现外部注册同名组，即便最终全部叶子命中也只记部分写入", async (t) => {
  userAssignmentEnv(t);
  const fixture = groupPricingFixture(t), { rt, calls } = fixture;
  const input = createInput((await getGroupPricing(rt)).baseHash);
  const writes = [];
  fixture.put = (key, replace) => {
    writes.push(key);
    replace();
    fixture.base.Customer = input.registerRatio;
    return Response.json({ success: true });
  };
  calls.length = 0;
  let blocked;
  await assert.rejects(createGroupPricingCustomerGroup(rt, input, actor), error => {
    assert.deepEqual([error.code, error.revision.status, error.revision.changes.map(change => change.applied)],
      ["OWN_OPTION_PARTIAL_WRITE", "partial", [true, true, true]]);
    blocked = error.revision;
    return true;
  });
  assert.deepEqual(writes, ["GroupGroupRatio"]);
  assert.equal(calls.filter(([method, path]) => method === "GET" && path === "/api/option/").length, 3);
  const { revisions } = await listGroupPricingRevisions(rt, {});
  assert.equal(revisions[0].status, "partial");
  await assert.rejects(previewGroupPricingUserAssignment(rt, { userId: 11, toGroup: "Customer", pricingRevisionId: blocked.id }, actor),
    { code: "USER_ASSIGN_STALE" });
});

const assignInput = { userId: 11, toGroup: "gold" };
const executeInput = (preview, input = assignInput) => ({ ...input, expectedGroup: preview.user.currentGroup,
  userPreviewHash: preview.userPreviewHash, previewExpiresAtMs: preview.previewExpiresAtMs, acknowledgeRoutingRisk: true });

test("换组预览签入权限版本、两组完整价格、原组和操作者，写成后只改同来源目录", async (t) => {
  userAssignmentEnv(t);
  const fixture = groupPricingFixture(t), { rt, calls } = fixture;
  await getGroupPricing(rt);
  fixture.overrides.default = Object.fromEntries(Array.from({ length: 201 }, (_, index) => [`g${String(index).padStart(3, "0")}`, 1]));
  const preview = await previewGroupPricingUserAssignment(rt, assignInput, actor);
  assert.deepEqual(preview.user, { id: 11, username: "a", displayName: "客户甲", currentGroup: "default", status: 1 });
  assert.deepEqual([preview.oldGroupOverrides.length, preview.oldGroupOverrideCount, preview.targetHasEnabledChannel], [200, 201, true]);
  assert.deepEqual(preview.oldGroupOverrides[0], { channelGroup: "g000", ratio: 1 });
  const input = executeInput(preview);
  fixture.overrides.default.g200 = 2;
  await assert.rejects(assignGroupPricingUser(rt, input, actor), { code: "USER_ASSIGN_STALE" });
  fixture.overrides.default.g200 = 1;
  await assert.rejects(assignGroupPricingUser(rt, input, { actor: "other" }), { code: "USER_ASSIGN_STALE" });
  await assert.rejects(assignGroupPricingUser(rt, { ...input, previewExpiresAtMs: Date.now() - 1 }, actor), { code: "USER_ASSIGN_STALE" });
  fixture.station.authVersion = 2;
  await assert.rejects(assignGroupPricingUser(rt, input, actor), { code: "USER_ASSIGN_STALE" });
  delete fixture.station.authVersion;
  assert.equal(fixture.userWrites.length, 0);
  calls.length = 0;
  const result = await assignGroupPricingUser(rt, input, actor);
  assert.deepEqual(calls, [["GET", "/api/status"], ["GET", "/api/user/self"], ["GET", "/api/option/"], ["GET", "/api/user/11"],
    ["PUT", "/api/user/"], ["GET", "/api/user/11"]]);
  assert.deepEqual(fixture.userWrites, [{ body: { id: 11, username: "a", display_name: "客户甲", remark: "", group: "gold" }, redirect: "manual" }]);
  assert.deepEqual([result.status, result.assignment.observedGroup, result.assignment.resultCode], ["applied", "gold", null]);
  assert.deepEqual([rt._userOpsDirectory.users[0].group, rt._ownUsersCache.list[0].group], ["gold", "gold"]);
  const noChange = await previewGroupPricingUserAssignment(rt, assignInput, actor);
  assert.deepEqual([noChange.alreadyInGroup, noChange.userPreviewHash, noChange.previewExpiresAtMs], [true, null, null]);
});

test("目标用户在读取倍率时被升为管理员，执行用随后读到的角色拒绝换组", async (t) => {
  userAssignmentEnv(t);
  const fixture = groupPricingFixture(t), { rt } = fixture;
  const input = executeInput(await previewGroupPricingUserAssignment(rt, assignInput, actor));
  fixture.read = () => {
    fixture.user.role = 10;
    return Response.json({ success: true, data: [
      { key: "GroupRatio", value: fixture.base }, { key: "GroupGroupRatio", value: fixture.overrides },
    ] });
  };
  await assert.rejects(assignGroupPricingUser(rt, input, actor), { code: "OWN_USER_ACCESS_DENIED", reason: "target_role" });
  assert.deepEqual(fixture.userWrites, []);
  assert.deepEqual((await listGroupPricingAssignments(rt, {})).assignments, []);
});

test("售价系数和专属价所用的公开倍率会使旧签名失效，备注仍参与签名", async (t) => {
  userAssignmentEnv(t);
  const fixture = groupPricingFixture(t, { sellRate: 2 }), { rt } = fixture;
  fixture.overrides.default = { silver: 3 };
  fixture.base.silver = 4;
  fixture.user.remark = "原备注";
  const preview = await previewGroupPricingUserAssignment(rt, assignInput, actor);
  assert.equal(preview.sellRate, 2);
  assert.equal(Object.hasOwn(preview.user, "remark"), false);
  const input = executeInput(preview);
  fixture.station.cnyPerUsd = 3;
  await assert.rejects(assignGroupPricingUser(rt, input, actor), { code: "USER_ASSIGN_STALE" });
  fixture.station.cnyPerUsd = 2;
  fixture.base.silver = 5;
  await assert.rejects(assignGroupPricingUser(rt, input, actor), { code: "USER_ASSIGN_STALE" });
  fixture.base.silver = 4;
  fixture.user.remark = "新备注";
  await assert.rejects(assignGroupPricingUser(rt, input, actor), { code: "USER_ASSIGN_STALE" });
  assert.deepEqual(fixture.userWrites, []);
});

test("从历史换回绑定记录、站点和现场分组，拒绝更换历史 ID 或切组后的漂移", async (t) => {
  userAssignmentEnv(t);
  const fixture = groupPricingFixture(t), { rt } = fixture;
  fixture.base.default = 1;
  fixture.user.group = "gold";
  const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
  const seed = async (patch, status = "applied") => {
    const row = await store.createAssignment({ stationId: fixture.station.id, namespaceKey, userId: 11, username: "a", actor: "tester",
      fromGroup: "default", toGroup: "gold", createdAtMs: Date.now(), ...patch });
    await store.updateAssignment(row.id, { observedGroup: "gold", status, resultCode: null, updatedAtMs: Date.now() });
    return row.id;
  };
  const valid = await seed({}, "applied_post_error"), another = await seed({});
  const invalid = [await seed({ stationId: "other" }), await seed({ namespaceKey: "b".repeat(64) }),
    await seed({ userId: 12 }), await seed({ fromGroup: "other" }), await seed({}, "unchanged")];
  const input = { userId: 11, toGroup: "default", revertAssignmentId: valid };
  const preview = await previewGroupPricingUserAssignment(rt, input, actor);
  const execution = executeInput(preview, input);
  for (const revertAssignmentId of invalid) {
    await assert.rejects(previewGroupPricingUserAssignment(rt, { ...input, revertAssignmentId }, actor),
      { code: "USER_ASSIGN_STALE", reason: "revert_source_mismatch" });
    await assert.rejects(assignGroupPricingUser(rt, { ...execution, revertAssignmentId }, actor),
      { code: "USER_ASSIGN_STALE", reason: "revert_source_mismatch" });
  }
  await assert.rejects(assignGroupPricingUser(rt, { ...execution, revertAssignmentId: another }, actor), { code: "USER_ASSIGN_STALE" });
  fixture.user.group = "third";
  await assert.rejects(previewGroupPricingUserAssignment(rt, input, actor), { code: "USER_ASSIGN_STALE", reason: "revert_group_changed" });
  await assert.rejects(assignGroupPricingUser(rt, execution, actor), { code: "USER_ASSIGN_STALE", reason: "revert_group_changed" });
  assert.equal(fixture.userWrites.length, 0);
  fixture.user.group = "gold";
  assert.equal((await assignGroupPricingUser(rt, execution, actor)).assignment.observedGroup, "default");
});

test("关联建组审计要匹配目标组和现场价格，价格改动或回滚后要求重新预览", async (t) => {
  userAssignmentEnv(t);
  const fixture = groupPricingFixture(t), { rt } = fixture;
  const { baseHash } = await getGroupPricing(rt);
  const created = await createGroupPricingCustomerGroup(rt, createInput(baseHash), actor);
  const input = { ...assignInput, toGroup: "Customer", pricingRevisionId: created.revision.id };
  const preview = await previewGroupPricingUserAssignment(rt, input, actor);
  assert.deepEqual(preview.targetGroupOverrides, [{ channelGroup: "gold", ratio: 1.3 }, { channelGroup: "silver", ratio: 1.4 }]);
  await assert.rejects(previewGroupPricingUserAssignment(rt, { ...input, toGroup: "gold" }, actor), { code: "USER_ASSIGN_STALE" });
  fixture.overrides.Customer.silver = 1.7;
  await assert.rejects(assignGroupPricingUser(rt, executeInput(preview, input), actor), { code: "USER_ASSIGN_STALE" });
  fixture.overrides.Customer.silver = 1.4;
  await rollbackGroupPricing(rt, { revisionId: created.revision.id, baseHash: created.data.baseHash }, actor);
  await assert.rejects(previewGroupPricingUserAssignment(rt, input, actor), { code: "USER_ASSIGN_STALE" });
});

test("换组审计保留四种终态，未结只阻挡同来源同用户且由下一次预览回读收口", async (t) => {
  userAssignmentEnv(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const fixture = groupPricingFixture(t), { rt } = fixture;
  const response = (status, body = { success: false }) => Response.json(body, { status });
  const change = async (putUser, code, expectedStatus, expectedGroup, expectedReason) => {
    now++;
    fixture.user.group = "default";
    const preview = await previewGroupPricingUserAssignment(rt, assignInput, actor);
    fixture.putUser = putUser;
    await assert.rejects(assignGroupPricingUser(rt, executeInput(preview), actor), error => {
      assert.deepEqual([error.code, error.assignment.status, error.assignment.observedGroup, error.reason], [code, expectedStatus, expectedGroup, expectedReason]);
      assert.doesNotMatch(JSON.stringify(error.assignment), /never-return|fixture-secret|quota|namespaceKey/);
      return true;
    });
  };
  await change(replace => { replace(); return response(500); }, "USER_ASSIGN_APPLIED_POST_ERROR", "applied_post_error", "gold");
  assert.equal(rt._userOpsDirectory.users[0].group, "gold");
  await change(() => response(403, { success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: "Missing permission: user:write" }),
    "OWN_USER_ACCESS_DENIED", "unchanged", "default", "scope");
  await change(() => response(401), "OWN_USER_TOKEN_INVALID", "unchanged", "default");
  await change(replace => { replace("third"); return response(500); }, "USER_ASSIGN_UNVERIFIED", "unverified", "third");
  await change(replace => {
    replace();
    fixture.readUser = () => response(401, { success: false, message: "never-return" });
    return response(401);
  }, "USER_ASSIGN_UNVERIFIED", "unverified", null, "token_invalid");
  const unverified = (await listGroupPricingAssignments(rt, { limit: "1" })).assignments[0];
  await assert.rejects(assignGroupPricingUser(rt, { ...assignInput, expectedGroup: "default", userPreviewHash: "f".repeat(64),
    previewExpiresAtMs: Date.now() + 60000, acknowledgeRoutingRisk: true }, actor), error => {
    assert.deepEqual([error.code, error.assignment.id], ["USER_ASSIGN_UNRESOLVED_PENDING", unverified.id]);
    return true;
  });
  fixture.readUser = null;
  const recovered = await previewGroupPricingUserAssignment(rt, assignInput, actor);
  assert.equal(recovered.alreadyInGroup, true);
  const history = await listGroupPricingAssignments(rt, { limit: "1" });
  assert.deepEqual([history.assignments[0].id, history.assignments[0].status, history.assignments[0].observedGroup, history.hasMore],
    [unverified.id, "applied_post_error", "gold", true]);
  assert.equal(fixture.userWrites.length, 5);
});

test("换组必须先落审计，写后保存失败保留未结，重新预览确认实际归属", async (t) => {
  userAssignmentEnv(t);
  const fixture = groupPricingFixture(t), { rt } = fixture;
  const store = rt._groupPricingStore;
  const input = executeInput(await previewGroupPricingUserAssignment(rt, assignInput, actor));
  const create = t.mock.method(store, "createAssignment", async () => { throw new Error("local insert failed"); });
  await assert.rejects(assignGroupPricingUser(rt, input, actor), { code: "USER_ASSIGN_AUDIT_UNAVAILABLE" });
  assert.deepEqual(fixture.userWrites, []);
  create.mock.restore();
  const update = t.mock.method(store, "updateAssignment", async () => { throw new Error("local update failed"); });
  await assert.rejects(assignGroupPricingUser(rt, input, actor), error => {
    assert.deepEqual([error.code, error.assignment.status], ["USER_ASSIGN_AUDIT_UNAVAILABLE", "pending"]);
    return true;
  });
  update.mock.restore();
  fixture.user.group = "third";
  assert.equal((await previewGroupPricingUserAssignment(rt, assignInput, actor)).user.currentGroup, "third");
  const { assignments } = await listGroupPricingAssignments(rt, {});
  assert.deepEqual([assignments[0].status, assignments[0].observedGroup, fixture.userWrites.length], ["unverified", "third", 1]);
});

test("换组执行遇到未结价格审计时不会尝试写用户", async (t) => {
  userAssignmentEnv(t);
  const fixture = groupPricingFixture(t), { rt } = fixture;
  const { baseHash } = await getGroupPricing(rt);
  const input = executeInput(await previewGroupPricingUserAssignment(rt, assignInput, actor));
  fixture.put = () => {
    fixture.read = () => Response.json({ success: false }, { status: 502 });
    return Response.json({ success: false }, { status: 502 });
  };
  await assert.rejects(applyGroupPricing(rt, applyInput(baseHash), actor), { code: "OWN_OPTION_UNVERIFIED" });
  await assert.rejects(assignGroupPricingUser(rt, input, actor), { code: "PRICING_UNRESOLVED_PENDING" });
  assert.deepEqual(fixture.userWrites, []);
});
