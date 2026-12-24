"use client";
// 上游下面的渠道：右边抽屉（渠道、Key、绑定日期、解绑）+「绑定渠道」「解绑」两个小窗口。上游资源只管绑定、解绑，和利润没有关系；每日利润只管算钱、绑了就自动算。
// 数据只有一个读：GET /api/reconciliation/channels/options（渠道、绑在哪个上游、哪把 Key、从哪天绑的）；Key 列表是 GET /api/reconciliation/upstreams/:id/keys（现有的 5 分钟缓存，不强制刷新）。
// 写：POST /api/reconciliation/channels/select-key（绑定）和 /stop（解绑）。
import { useCallback, useEffect, useMemo, useState } from "react";
import { App, Button, Drawer, Grid, Input, Modal, Radio, Select } from "antd";
import { api } from "../../../lib/client";
import { describeError } from "../../../lib/error-copy";
import { formatDayKey, formatZonedDateTime } from "../../../lib/format";
import { channelChoices, defaultChannelId, keyChoices, rotationInstants, rotationWallTime } from "../../../lib/channel-binding.js";
import { CHANNEL_BINDING } from "../../../lib/channel-binding-text";
import { Icon, Sym } from "../../components/icons";
import { useDrawerEscape } from "../../components/drawer-escape";

export type ChannelOption = {
  channelId: number; name: string; address: string; enabled: boolean; ruleId: string | null; upstreamStationId: string | null; tokenId: number | null; tokenName: string | null;
  tokenGroup: string | null; sinceDay: string | null; suggestedUpstreamId: string | null;
  tokenRatio?: number | null; tokenRatioReadAt?: number | null;
  optedOut?: boolean;
  identified?: { state: string; upstreamStationId?: string; upstreamName?: string | null; tokenId?: number; tokenName?: string | null } | null;
  stoppedRotation?: { ruleId: string; upstreamStationId: string; tokenName: string | null } | null;
  rotation?: { upstreamStationId: string; tokenId: number; lastConfirmedAtMs: number | null; observedByMs: number | null; multipleChanges?: boolean };
};
export type ChannelOptions = { ok: true; channels: ChannelOption[]; upstreams: { id: string; name: string }[] } | { ok: false; code: string };

export function useChannelOptions(ownStationId: string | null | undefined, reloadToken = 0) {
  const [options, setOptions] = useState<ChannelOptions | null>(null);
  const reload = useCallback(async (force = false) => {
    if (!ownStationId) { setOptions(null); return; }
    try { setOptions(await api(`/api/reconciliation/channels/options?ownStationId=${encodeURIComponent(ownStationId)}${force ? "&force=true" : ""}`)); } catch { setOptions(null); }
  }, [ownStationId]);
  useEffect(() => { void reload(); }, [reload, reloadToken]);
  return { options, reload };
}

export type Upstream = { id: string; name: string; address?: string };

function KeyRatio({ channel, purchaseRate, tz }: { channel: ChannelOption; purchaseRate: number | null; tz: string }) {
  const ratio = channel.tokenRatio;
  const format = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  const title = ratio == null ? CHANNEL_BINDING.ratioUnread : [CHANNEL_BINDING.ratioSource,
    channel.tokenRatioReadAt ? CHANNEL_BINDING.ratioReadAt(formatZonedDateTime(channel.tokenRatioReadAt, tz)) : ""].filter(Boolean).join(" · ");
  return <div className="jy-channels-ratio">
    <div className="jy-key-ratio" title={title}>{CHANNEL_BINDING.ratio} <b>{ratio == null || purchaseRate == null ? "—" : `¥${format(ratio * purchaseRate)}`}</b></div>
    <div className="jy-key-ratio-formula"><span>{CHANNEL_BINDING.upstreamRatio} {ratio == null ? "—" : `${format(ratio)}×`}</span>{" × "}<span>{CHANNEL_BINDING.purchaseRate} {purchaseRate == null ? "待确认" : `¥${format(purchaseRate)}`}</span></div>
    {channel.tokenRatioReadAt ? <span className="jy-caption">{CHANNEL_BINDING.ratioReadAt(formatZonedDateTime(channel.tokenRatioReadAt, tz))}</span> : null}
  </div>;
}

// 右边抽屉：这个上游下挂着的渠道
export function ChannelsDrawer({ upstream, channels, purchaseRate, tz, onClose, onBind, onUnbind, onSwap }: {
  upstream: Upstream | null; channels: ChannelOption[]; purchaseRate: number | null; tz: string; onClose: () => void; onBind: () => void; onUnbind: (channel: ChannelOption) => void; onSwap: (channel: ChannelOption) => void;
}) {
  const screens = Grid.useBreakpoint();
  const mine = useMemo(() => channels.filter((item) => item.upstreamStationId === upstream?.id).sort((a, b) => Number(!!b.rotation) - Number(!!a.rotation) || String(a.sinceDay).localeCompare(String(b.sinceDay)) || a.channelId - b.channelId), [channels, upstream]);
  useDrawerEscape(!!upstream, onClose);
  const C = CHANNEL_BINDING;
  return <Drawer
    className="jy-drawer jy-channels-drawer" placement="right" size={screens.md === false ? "100%" : 900} open={!!upstream} onClose={onClose} keyboard={false} destroyOnHidden
    title={upstream ? <>{C.drawerTitle(upstream.name)} <span className="jy-caption">{mine.length}</span></> : null}
  >
    <div className="jy-channels-top"><Button size="small" onClick={onBind}>{`＋ ${C.bindButton}`}</Button></div>
    {!mine.length ? <p className="jy-caption jy-channels-empty">{C.empty}</p> : screens.md === false ? (
      // 手机：一个渠道一张卡片（名字和 Key 一行，绑定日期和「换 Key」「解绑」一行）；电脑上还是表
      <ul className="jy-channels-cards">
        {mine.map((channel) => <li key={channel.channelId}>
          <div className="jy-channels-cards__top"><strong>{channel.name}</strong>{channel.rotation ? <em className="jy-tag jy-tag--warn">{C.pendingRotationTag}</em> : null}<span className="jy-caption">{channel.tokenName ? C.keyOf(channel.tokenName, channel.tokenGroup) : ""}</span></div>
          <KeyRatio channel={channel} purchaseRate={purchaseRate} tz={tz} />
          <div className="jy-channels-cards__bottom">
            <span className="jy-caption">{channel.sinceDay ? `${C.cols.since} ${formatDayKey(channel.sinceDay, tz)}` : ""}</span>
            <span className="jy-channels-cards__actions">
              <Button type="link" size="small" aria-label={`${channel.rotation ? C.confirmSwap : C.swap} ${channel.name}`} onClick={() => onSwap(channel)}>{channel.rotation ? C.confirmSwap : C.swap}</Button>
              <Button type="link" size="small" aria-label={`${C.unbind} ${channel.name}`} onClick={() => onUnbind(channel)}>{C.unbind}</Button>
            </span>
          </div>
        </li>)}
      </ul>
    ) : (
      <div className="jy-table-wrap">
        <table className="jy-data jy-channels-table">
          <thead><tr><th scope="col">{C.cols.channel}</th><th scope="col">{C.cols.key}</th><th scope="col">{C.cols.since}</th><th scope="col" className="r">{C.cols.actions}</th></tr></thead>
          <tbody>
            {mine.map((channel) => <tr key={channel.channelId}>
              <td><span>{channel.name}</span>{channel.rotation ? <> <em className="jy-tag jy-tag--warn">{C.pendingRotationTag}</em></> : null}</td>
              <td><span>{channel.tokenName ? C.keyOf(channel.tokenName, channel.tokenGroup) : ""}</span><KeyRatio channel={channel} purchaseRate={purchaseRate} tz={tz} /></td>
              <td>{channel.sinceDay ? formatDayKey(channel.sinceDay, tz) : ""}</td>
              <td className="r">
                <Button type="link" size="small" aria-label={`${channel.rotation ? C.confirmSwap : C.swap} ${channel.name}`} onClick={() => onSwap(channel)}>{channel.rotation ? C.confirmSwap : C.swap}</Button>
                <Button type="link" size="small" aria-label={`${C.unbind} ${channel.name}`} onClick={() => onUnbind(channel)}>{C.unbind}</Button>
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>
    )}
  </Drawer>;
}

// 挑 Key 的下拉（绑定渠道、换 Key 两个小窗口共用）：打开小窗口时现读一次这个上游的 Key 列表（force=true，不吃 5 分钟缓存；平时不读），
// 能选的在前，不能选的也列出来、灰着点不了、后面一句原因（名字重复 / 已停用、已过期、额度用完了）
export type KeyOption = { value: number; label: string; disabled?: boolean; reason?: string };
export type KeyOptions = { options: KeyOption[]; usable: number };
const keyReasonText = (reason: { code: string; channel?: string; count?: number; name?: string }) => {
  const R = CHANNEL_BINDING.keyReason;
  if (reason.code === "KEY_GROUP_UNSUPPORTED") return describeError({ code: reason.code }).text;
  return reason.code === "DUPLICATE" ? R.duplicate(reason.count ?? 0, reason.name ?? "") : reason.code === "EXPIRED" ? R.expired : reason.code === "EXHAUSTED" ? R.exhausted : R.disabled;
};
async function loadKeyOptions(upstreamId: string, exceptTokenId: number | null = null): Promise<KeyOptions> {
  const metadata: any = await api(`/api/reconciliation/upstreams/${encodeURIComponent(upstreamId)}/keys?force=true`);
  // 强制读时读不到 Key 目录，后台不报错、给空列表加这个原因：当成读失败
  if (!metadata?.tokens?.length && metadata?.capability?.reason === "KEY_METADATA_UNAVAILABLE") throw new Error("KEY_METADATA_UNAVAILABLE");
  const { usable, blocked } = keyChoices(metadata?.tokens, { platform: metadata?.platform, exceptTokenId });
  const label = (token: any) => CHANNEL_BINDING.keyOf(token.name, token.group);
  return { usable: usable.length, options: [...usable.map((token: any) => ({ value: token.id as number, label: label(token) })),
    ...blocked.map(({ token, reason }: any) => ({ value: token.id as number, label: label(token), disabled: true, reason: keyReasonText(reason) }))] };
}
function useKeyIdleHint(ownStationId: string, channelId: number | null | undefined, upstreamId: string | null | undefined, tokenId: number | null) {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    setIdle(false);
    if (!ownStationId || channelId == null || !upstreamId || tokenId == null) return;
    let alive = true;
    const query = new URLSearchParams({ ownStationId, channelId: String(channelId), upstreamStationId: upstreamId, tokenId: String(tokenId) });
    api(`/api/reconciliation/channels/key-usage?${query}`).then((result: any) => { if (alive) setIdle(result?.checked === true && result?.idle === true); }).catch(() => { if (alive) setIdle(false); });
    return () => { alive = false; };
  }, [ownStationId, channelId, upstreamId, tokenId]);
  return idle;
}

function KeySelect({ aria, placeholder, value, keys, failed, disabled, onChange }: { aria: string; placeholder: string; value: number | null; keys: KeyOptions | null; failed: boolean; disabled: boolean; onChange: (value: number) => void }) {
  const M = CHANNEL_BINDING.bindModal;
  return <Select
    showSearch virtual={false} className="jy-bind-select" aria-label={aria} placeholder={placeholder} value={value ?? undefined} options={keys?.options ?? []} loading={keys == null && !failed} disabled={disabled}
    getPopupContainer={(triggerNode) => triggerNode.parentElement!}
    filterOption={(input, option) => `${option?.label ?? ""} ${(option as KeyOption | undefined)?.reason ?? ""}`.toLowerCase().includes(input.trim().toLowerCase())}
    optionRender={(option) => { const item = option.data as KeyOption; return item.disabled ? <span className="jy-key-off"><span>{item.label}</span><small>{item.reason}</small></span> : item.label; }}
    popupRender={(menu) => <>{keys && keys.usable === 0 && keys.options.length ? <div className="jy-key-none">{CHANNEL_BINDING.keyReason.none}</div> : null}{menu}</>}
    notFoundContent={failed ? M.keysFailed : M.noKeys} onChange={onChange}
  />;
}

// 「绑定渠道」：搜索框 + 固定高的渠道列表（你站上还没绑的；地址对得上这个上游的一组在前；已禁用的默认不列）+ Key 下拉（这个上游里可用的）
export function BindChannelModal({ upstream, ownStationId, options, onClose, onDone }: {
  upstream: Upstream | null; ownStationId: string; options: ChannelOptions | null; onClose: () => void; onDone: () => void | Promise<void>;
}) {
  const { message } = App.useApp();
  const channels = options?.ok ? options.channels : [];
  const [channelId, setChannelId] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [showDisabled, setShowDisabled] = useState(false);
  const [tokenId, setTokenId] = useState<number | null>(null);
  const [keys, setKeys] = useState<KeyOptions | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const M = CHANNEL_BINDING.bindModal;
  const choices = useMemo(() => (upstream ? channelChoices(channels, upstream.id, { query, showDisabled }) : null), [channels, upstream, query, showDisabled]);

  useEffect(() => { // 每次打开：只有一个启用的渠道对得上才替用户选好
    if (!upstream) return;
    setChannelId(defaultChannelId(channels, upstream.id)); setQuery(""); setShowDisabled(false); setTokenId(null); setKeys(null); setFailed(false); setSaving(false); setReleasing(false);
  }, [upstream?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { // 打开弹窗后渠道目录才到达时补做一次默认选中
    if (!upstream || channelId != null) return;
    const def = defaultChannelId(channels, upstream.id);
    if (def != null) setChannelId(def);
  }, [upstream?.id, channels]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!upstream) return;
    let alive = true;
    loadKeyOptions(upstream.id).then((loaded) => {
      if (!alive) return;
      setKeys(loaded);
      if (loaded.usable === 1) setTokenId(loaded.options[0].value);
    }).catch(() => { if (alive) { setKeys(null); setFailed(true); } });
    return () => { alive = false; };
  }, [upstream?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // 选中的渠道被搜索挡住、或被收起的已禁用挡住时，不算选着
  const channel = choices?.visible.find((item) => item.channelId === channelId) ?? null;
  const identifiedSame = !!upstream && channel?.identified?.state === "identified" && channel.identified.upstreamStationId === upstream.id;
  const identifiedOther = !!upstream && channel?.identified?.state === "identified" && channel.identified.upstreamStationId && channel.identified.upstreamStationId !== upstream.id;
  const identifiedUnsupported = channel?.identified?.state === "multi_key" || channel?.identified?.state === "keyless";
  useEffect(() => {
    if (!identifiedSame || !channel?.identified?.tokenId || !keys) return;
    const match = keys.options.find((item) => !item.disabled && item.value === channel.identified!.tokenId);
    if (match) setTokenId(match.value);
  }, [identifiedSame, channel?.channelId, channel?.identified?.tokenId, keys]);
  const idleHint = useKeyIdleHint(ownStationId, channel?.channelId, upstream?.id, tokenId);
  if (!upstream) return null;
  const releaseStopped = async () => {
    if (!channel?.stoppedRotation) return;
    setReleasing(true);
    try {
      await api("/api/reconciliation/channels/select-key", { body: { ownStationId, channelId: channel.channelId, changeMode: "release", expectedRuleId: channel.stoppedRotation.ruleId } });
      message.success(M.releasedStopped);
      await onDone();
    } catch (error: any) {
      message.error(describeError({ code: error?.code, message: error?.message }).text);
    } finally { setReleasing(false); }
  };
  const submit = async () => {
    setSaving(true);
    try {
      await api("/api/reconciliation/channels/select-key", { body: { ownStationId, channelId: channel?.channelId, upstreamStationId: upstream.id, tokenId } });
      message.success(CHANNEL_BINDING.done.bound(channel?.name ?? "", upstream.name));
      onClose();
      await onDone();
    } catch (error: any) {
      message.error(describeError({ code: error?.code, message: error?.message }).text);
    } finally { setSaving(false); }
  };
  const selectChannel = (nextId: number) => {
    setChannelId(nextId);
    setTokenId(keys?.usable === 1 ? keys.options[0].value : null);
  };
  return <Modal open centered title={M.title} okText={M.ok} cancelText={M.cancel} okButtonProps={{ disabled: !channel || tokenId == null || identifiedUnsupported }} confirmLoading={saving} onCancel={onClose} onOk={() => void submit()} width="min(520px, calc(100vw - 24px))" className="jy-bind-modal" destroyOnHidden>
    <p className="jy-caption">{M.sub(upstream.name, upstream.address || "")}</p>
    <label className="jy-bind-label">{M.channel}</label>
    <Input
      allowClear className="jy-bind-search" aria-label={M.searchAria} placeholder={M.search} prefix={<Icon name="search" />} value={query} disabled={saving}
      onChange={(event) => setQuery(event.target.value)}
    />
    {choices?.noMatch ? <p className="jy-caption jy-bind-nomatch"><Sym kind="info" /><span>{M.noMatch}</span></p> : null}
    <Radio.Group className="jy-bind-list" value={channel?.channelId ?? null} onChange={(event) => selectChannel(event.target.value)}>
      {choices?.visible.length ? choices.groups.map((group, index) => (
        <div key={group.title ?? index} role="group" aria-label={group.title ? (group.title === "match" ? M.groupMatch : M.groupOther) : undefined}>
          {group.title ? <div className="jy-bind-group">{group.title === "match" ? M.groupMatch : M.groupOther}</div> : null}
          {group.channels.map((item) => {
            const off = item.enabled === false;
            return <Radio key={item.channelId} value={item.channelId} className="jy-bind-row">
              <span className="jy-bind-channel">
                <span className="jy-bind-line">
                  <span className={`jy-bind-name${off ? " is-off" : ""}`} title={item.name}>{item.name}</span>
                  {off ? <em className="jy-tag jy-tag--type jy-bind-off">{M.disabledTag}</em> : null}
                </span>
                {item.address && !item.name.includes(item.address) ? <small className="jy-caption jy-bind-addr" title={item.address}>{item.address}</small> : null}
              </span>
            </Radio>;
          })}
        </div>
      )) : <p className="jy-caption jy-bind-empty">{choices && !channels.some((item) => item.ruleId == null) ? M.noChannels : M.notFound}</p>}
    </Radio.Group>
    {choices?.disabledCount ? <button type="button" className="jy-link-btn jy-bind-toggle" aria-expanded={showDisabled} onClick={() => setShowDisabled((on) => !on)}>{showDisabled ? M.hideDisabled : M.showDisabled(choices.disabledCount)}</button> : null}
    <label className="jy-bind-label">{M.key}</label>
    <KeySelect aria={M.key} placeholder={M.keyPlaceholder} value={tokenId} keys={keys} failed={failed} disabled={saving} onChange={setTokenId} />
    {identifiedSame && channel?.identified?.tokenName ? <p className="jy-caption jy-bind-hint">{M.identifiedSame(channel.identified.tokenName)}</p> : keys?.usable === 1 ? <p className="jy-caption jy-bind-hint">{CHANNEL_BINDING.bindModal.onlyOne}</p> : null}
    {identifiedOther ? <p className="jy-caption jy-bind-hint jy-bind-hint-warn" role="status">{M.identifiedOther(channel?.identified?.upstreamName || "另一个上游", channel?.identified?.tokenName || null)}</p> : null}
    {identifiedUnsupported ? <p className="jy-caption jy-bind-hint jy-bind-hint-warn" role="status">{M.identifiedUnsupported}</p> : null}
    {channel?.optedOut ? <p className="jy-caption jy-bind-hint">{M.optedOutHint}</p> : null}
    {channel?.stoppedRotation ? <p className="jy-caption jy-bind-hint jy-bind-hint-warn" role="status">{M.stoppedRotationHint} <Button type="link" size="small" loading={releasing} onClick={() => void releaseStopped()}>{M.releaseStopped}</Button></p> : null}
    {idleHint && channel ? <p className="jy-caption jy-bind-hint jy-bind-hint-warn" role="status">{CHANNEL_BINDING.keyIdleHint(channel.name)}</p> : null}
    {failed ? <p className="jy-caption jy-bind-hint">{M.keysFailed}</p> : null}
  </Modal>;
}

export function SwapKeyModal({ channel, upstream, ownStationId, options, tz, onClose, onDone }: {
  channel: ChannelOption | null; upstream: Upstream | null; ownStationId: string; options: ChannelOptions | null; tz: string; onClose: () => void; onDone: () => void | Promise<void>;
}) {
  const { message } = App.useApp();
  const rotation = channel?.rotation;
  const [targetId, setTargetId] = useState(rotation?.upstreamStationId || channel?.upstreamStationId || upstream?.id);
  const [changeMode, setChangeMode] = useState<"rotate" | "correct">("rotate");
  const [openedAt] = useState(() => Math.floor(Date.now() / 1000) * 1000);
  const [wall, setWall] = useState(() => rotation ? "" : rotationWallTime(openedAt, tz));
  const [fold, setFold] = useState<number | null>(openedAt);
  const instants = useMemo(() => rotationInstants(wall, tz), [wall, tz]);
  const effectiveAtMs = instants.length === 1 ? instants[0] : instants.find((at) => at === fold);
  const [tokenId, setTokenId] = useState<number | null>(null);
  const [keys, setKeys] = useState<KeyOptions | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const M = CHANNEL_BINDING.swapModal;
  const timeError = changeMode !== "rotate" ? null : rotation?.multipleChanges ? "待确认期间换过多次 Key，无法用一个时间分清费用。受影响的账单暂不计入利润。" : !wall ? M.required : !instants.length ? M.invalid
    : effectiveAtMs == null ? "这个钟点出现两次，请选择实际使用的时区偏移。" : effectiveAtMs > Date.now() ? M.future
    : (rotation?.lastConfirmedAtMs != null && effectiveAtMs < rotation.lastConfirmedAtMs) || (rotation?.observedByMs != null && effectiveAtMs > rotation.observedByMs) ? M.outOfRange : null;
  useEffect(() => {
    if (!channel || !targetId) return;
    let alive = true;
    setTokenId(null); setKeys(null); setFailed(false);
    loadKeyOptions(targetId, targetId === channel.upstreamStationId && !rotation?.multipleChanges ? channel.tokenId : null).then((loaded) => {
      if (!alive) return;
      setKeys(loaded);
      if (targetId === rotation?.upstreamStationId) {
        if (loaded.options.some((item) => !item.disabled && item.value === rotation.tokenId)) setTokenId(rotation.tokenId);
      } else if (loaded.usable === 1) setTokenId(loaded.options[0].value);
    }).catch(() => { if (alive) { setKeys(null); setFailed(true); } });
    return () => { alive = false; };
  }, [channel, targetId, rotation]);
  const idleHint = useKeyIdleHint(ownStationId, channel?.channelId, targetId, tokenId);
  if (!channel || !upstream) return null;
  const upstreams = options?.ok ? options.upstreams : [upstream];
  const submit = async () => {
    if (!channel.ruleId || !targetId || !tokenId || timeError) return;
    setSaving(true);
    try {
      await api("/api/reconciliation/channels/select-key", { body: { ownStationId, channelId: channel.channelId, upstreamStationId: targetId, tokenId,
        changeMode, expectedRuleId: channel.ruleId, ...(changeMode === "rotate" && { effectiveAtMs }) } });
      const next = keys?.options.find((item) => item.value === tokenId)?.label.split(" · ")[0] ?? "";
      message.success(CHANNEL_BINDING.swapDone.plain(next));
      onClose();
      await onDone();
    } catch (error: any) {
      message.error(["KEY_ROTATION_TIME_INVALID", "KEY_ROTATION_PLAN_CHANGED"].includes(error?.code) ? error.message : describeError({ code: error?.code, message: error?.message }).text);
      if (error?.code === "KEY_ROTATION_PLAN_CHANGED") { onClose(); await onDone(); }
    } finally { setSaving(false); }
  };
  return <Modal open centered title={M.title} okText={changeMode === "correct" ? M.correctOk : M.ok} cancelText={M.cancel} okButtonProps={{ disabled: tokenId == null || !!timeError, danger: changeMode !== "rotate" }} confirmLoading={saving} cancelButtonProps={{ disabled: saving }} onCancel={() => { if (!saving) onClose(); }} onOk={() => void submit()} width="min(520px, calc(100vw - 24px))" className="jy-swap-modal" destroyOnHidden>
    <p className="jy-caption">{M.sub(channel.name, upstreams.find((item) => item.id === channel.upstreamStationId)?.name || upstream.name)}</p>
    <label className="jy-bind-label">{M.current}</label>
    <div className="jy-swap-current">{channel.tokenName ? CHANNEL_BINDING.keyOf(channel.tokenName, channel.tokenGroup) : ""}</div>
    <label className="jy-bind-label">{M.upstream}</label>
    <Select aria-label={M.upstream} className="jy-bind-select" disabled={saving} value={targetId} onChange={(id) => { setTokenId(null); setKeys(null); setTargetId(id); }}
      options={upstreams.map((item) => ({ value: item.id, label: item.name }))} />
    <label className="jy-bind-label">{M.next}</label>
    <KeySelect aria={M.next} placeholder={M.nextPlaceholder} value={tokenId} keys={keys} failed={failed} disabled={saving} onChange={setTokenId} />
    {keys?.usable === 1 && tokenId != null ? <p className="jy-caption jy-bind-hint">{CHANNEL_BINDING.bindModal.onlyOne}</p> : null}
    {idleHint && channel ? <p className="jy-caption jy-bind-hint jy-bind-hint-warn" role="status">{CHANNEL_BINDING.keyIdleHint(channel.name)}</p> : null}
    <label className="jy-bind-label">{M.mode}</label>
    <Radio.Group aria-label={M.mode} value={changeMode} disabled={saving} onChange={(event) => setChangeMode(event.target.value)}>
      <Radio value="rotate">{M.rotate}</Radio>
      <Radio value="correct">{M.correct}</Radio>
    </Radio.Group>
    <p className="jy-caption jy-bind-hint">{changeMode === "rotate" ? M.rotationHelp : M.correctionHelp}</p>
    {changeMode === "rotate" && <>
      <label className="jy-bind-label" htmlFor="jy-rotation-time">{M.effective}（{tz}）</label>
      <Input id="jy-rotation-time" type="datetime-local" step="0.001" value={wall} disabled={saving} onChange={(event) => { setWall(event.target.value); setFold(null); }}
        aria-invalid={!!wall && !!timeError} aria-describedby={timeError ? "jy-rotation-error" : undefined} />
      {instants.length > 1 && <Radio.Group aria-label="选择时区偏移" value={fold} disabled={saving} onChange={(event) => setFold(event.target.value)}>
        {instants.map((at) => <Radio key={at} value={at}>{new Intl.DateTimeFormat("zh-CN", { timeZone: tz, timeZoneName: "shortOffset", hour: "2-digit", minute: "2-digit" }).format(at)}</Radio>)}
      </Radio.Group>}
      {rotation?.lastConfirmedAtMs != null && <p className="jy-caption jy-bind-hint">{M.lastOld}　{rotationWallTime(rotation.lastConfirmedAtMs, tz).replace("T", " ")}</p>}
      {rotation?.observedByMs != null && <p className="jy-caption jy-bind-hint">{M.firstNew}　{rotationWallTime(rotation.observedByMs, tz).replace("T", " ")}</p>}
      {timeError && <p id="jy-rotation-error" className="jy-caption jy-bind-hint" role="status">{timeError}</p>}
    </>}
    {saving ? <p className="jy-caption jy-swap-working" role="status">{M.working}</p> : null}
  </Modal>;
}

// 「解绑「高速 A」？」
export function UnbindModal({ channel, upstreamName, ownStationId, onClose, onDone }: {
  channel: ChannelOption | null; upstreamName: string; ownStationId: string; onClose: () => void; onDone: () => void | Promise<void>;
}) {
  const { message } = App.useApp();
  const [saving, setSaving] = useState(false);
  if (!channel) return null;
  const M = CHANNEL_BINDING.unbindModal;
  const submit = async () => {
    setSaving(true);
    try {
      await api("/api/reconciliation/channels/stop", { body: { ownStationId, channelIds: [channel.channelId], expectedRuleId: channel.ruleId } });
      message.success(CHANNEL_BINDING.done.unbound(channel.name));
      onClose();
      await onDone();
    } catch (error: any) {
      message.error(describeError({ code: error?.code, message: error?.message }).text);
    } finally { setSaving(false); }
  };
  return <Modal open centered title={M.title(channel.name)} okText={M.ok} cancelText={M.cancel} okButtonProps={{ danger: true }} confirmLoading={saving} onCancel={onClose} onOk={() => void submit()} width={420} destroyOnHidden>
    <p>{M.body(channel.name, upstreamName)}</p>
    <p className="jy-caption">{M.correctTip}</p>
  </Modal>;
}
