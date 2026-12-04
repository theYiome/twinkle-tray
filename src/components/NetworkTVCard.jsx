import React, { useEffect, useState } from "react"
import Slider from "./Slider"
import PanelStatus from "./PanelStatus"
import IconButton from "./IconButton"
import { DisplayActions, tvIsOn } from "./DisplayPower"

// Throttled so dragging a slider doesn't queue up a request per pixel. The
// last value always gets sent, so the slider never stops short of where it ended.
function useLatestSender(send, delay = 150) {
    const [state] = useState({ timeout: false, pending: undefined, hasPending: false, send })
    state.send = send
    const flush = () => {
        state.timeout = false
        if (!state.hasPending) return
        state.hasPending = false
        state.send(state.pending)
        state.timeout = setTimeout(flush, delay)
    }
    return value => {
        state.pending = value
        state.hasPending = true
        if (!state.timeout) flush()
    }
}

const REMOTE_BUTTONS = [
    { button: "back", icon: "&#xE72B;", label: "PANEL_TV_REMOTE_BACK" },
    { button: "up", icon: "&#xE70E;", label: "PANEL_TV_REMOTE_UP" },
    { button: "home", icon: "&#xE80F;", label: "PANEL_TV_REMOTE_HOME" },
    { button: "left", icon: "&#xE76B;", label: "PANEL_TV_REMOTE_LEFT" },
    { button: "ok", icon: "&#xE73E;", label: "PANEL_TV_REMOTE_OK" },
    { button: "right", icon: "&#xE76C;", label: "PANEL_TV_REMOTE_RIGHT" },
    { button: "volumeDown", icon: "&#xE738;", label: "PANEL_TV_REMOTE_VOLUME_DOWN" },
    { button: "down", icon: "&#xE70D;", label: "PANEL_TV_REMOTE_DOWN" },
    { button: "volumeUp", icon: "&#xE710;", label: "PANEL_TV_REMOTE_VOLUME_UP" }
]

const AMBILIGHT_GROUPS = [
    { group: "video", label: "PANEL_TV_AMBILIGHT_VIDEO" },
    { group: "audio", label: "PANEL_TV_AMBILIGHT_AUDIO" },
    { group: "color", label: "PANEL_TV_AMBILIGHT_COLOR" }
]

export default function NetworkTVCard({ T }) {
    const [control, setControl] = useState(window.displayControl)
    const [error, setError] = useState(false)
    // "remote", "ambilight" or null: one at a time keeps the card short
    const [sheet, setSheet] = useState(null)
    const toggleSheet = name => setSheet(sheet === name ? null : name)

    useEffect(() => {
        const handleUpdate = e => setControl(e.detail)
        window.addEventListener("displayControlUpdated", handleUpdate)
        window.ipc.send("request-display-control")
        return () => window.removeEventListener("displayControlUpdated", handleUpdate)
    }, [])

    const run = async (command, args) => {
        setError(false)
        const response = await window.sendDisplayControl(command, args)
        if (!response.ok) setError(response.error)
    }

    const sendVolume = useLatestSender(level => run("tv.volume", { level }))
    const sendDim = useLatestSender(level => run("display.dim", { key: display?.key, level }))
    const sendBrightness = useLatestSender(level => run("tv.brightness", { level }))
    const sendServiceValue = useLatestSender(({ id, value }) => run("tv.serviceControl", { id, value }))

    const tv = control?.tv
    if (!tv?.paired) return null

    // The TV's own control service, when it's connected. Its controls are found by role.
    const service = (tv.service?.status === "connected" ? tv.service : null)
    const serviceControl = role => service?.controls.find(entry => entry.role === role && entry.writable !== false) ?? null
    const serviceValue = entry => (entry ? service.values[entry.id] : undefined)
    const setServiceValue = (entry, value) => run("tv.serviceControl", { id: entry.id, value })
    const ownBrightness = (tv.ownBrightness ? serviceControl("brightness") : null)
    const pictureMode = serviceControl("picture_mode")
    const peakLight = serviceControl("peak_light")
    const screenOff = serviceControl("screen_off")
    // Ambilight and sound style through the TV's own service, when it offers them
    const ambilightMode = serviceControl("ambilight_mode")
    const ambilightLevel = serviceControl("ambilight_brightness")
    const soundMode = serviceControl("sound_mode")
    const ambilightOn = (ambilightMode ? (serviceValue(ambilightMode) ?? "off") !== "off" : !!tv.ambilight)
    const serviceMute = serviceControl("mute")
    // Only when the TV's API doesn't give the volume, so there's never two sliders
    const serviceVolume = (tv.volume === null ? serviceControl("volume") : null)
    const canShowPC = (tv.showing === "tv" && !!serviceControl("input"))

    const display = control.displays?.find(entry => entry.devicePath === tv.displayPath)
    const isOn = tvIsOn(tv)
    const controlsUnavailable = tv.api === "down" || tv.api === "unauthorized"
    const unavailableReason = (controlsUnavailable ? T.t("PANEL_TV_UNAVAILABLE") : false)
    // Keys can still go over the backup link, but reading and setting things can't
    const usingBackup = (controlsUnavailable && (tv.backupPaired || !!service))
    const keysReason = (usingBackup ? false : unavailableReason)
    const keysOffReason = (isOn ? keysReason : T.t("PANEL_TV_STATUS_STANDBY"))
    const failedAt = tv.standbyFailure && new Date(tv.standbyFailure.at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })
    // Only shown when it's something other than plainly on
    const statusText = (tv.changing ? T.t(tv.changing === "on" ? "PANEL_TV_STATUS_TURNING_ON" : "PANEL_TV_STATUS_TURNING_OFF") : {
        on: null,
        standby: T.t("PANEL_TV_STATUS_STANDBY"),
        unreachable: T.t("PANEL_TV_STATUS_OFFLINE"),
        unknown: T.t("PANEL_TV_STATUS_CHECKING")
    }[tv.power])
    const ready = (isOn && tv.power === "on")
    const showRemote = (sheet === "remote" && ready && !keysReason)
    const showAmbilight = (sheet === "ambilight" && ready && !unavailableReason)

    return (
        <div className="panel-card network-tv-card">
            <div className="monitor-item">
                <div className="name-row">
                    <div className="icon"><span>&#xE7F4;</span></div>
                    <div className="title">{tv.name || T.t("PANEL_TV_NAME")}</div>
                    {statusText ? <div className="panel-card-state">{statusText}</div> : null}
                    <DisplayActions T={T} monitorKey={display?.key} forTV={true} onError={setError} />
                </div>
            </div>
            {ready ? (
                <div className="tv-buttons" role="toolbar" aria-label={tv.name || T.t("PANEL_TV_NAME")}>
                    {display ? <IconButton icon="&#xE7F4;" label={display.active ? T.t("PANEL_TV_DISCONNECT") : T.t("PANEL_TV_CONNECT")} active={display.active} onClick={() => run("display.setActive", { key: display.key, active: !display.active })} /> : null}
                    {display?.mirroredWith?.length ? <IconButton icon="&#xE9A6;" label={T.t("PANEL_TV_EXTEND")} onClick={() => run("display.setActive", { key: display.key, active: true, extend: true })} /> : null}
                    {display?.active && display.hdr !== "unsupported" ? <IconButton icon="&#xE790;" label={T.t("PANEL_TV_HDR")} active={display.hdr === "on"} onClick={() => run("display.setHDR", { key: display.key, on: display.hdr !== "on" })} /> : null}
                    <IconButton icon="&#xE793;" label={T.t("PANEL_TV_AMBILIGHT")} active={ambilightOn} expanded={showAmbilight} disabledReason={ambilightMode ? undefined : unavailableReason} onClick={() => toggleSheet("ambilight")} />
                    <IconButton icon="&#xE7C2;" label={T.t("PANEL_TV_REMOTE")} expanded={showRemote} disabledReason={keysReason} onClick={() => toggleSheet("remote")} />
                    {screenOff ? <IconButton icon="&#xE708;" label={screenOff.label || T.t("PANEL_TV_SCREEN_OFF")} active={!!serviceValue(screenOff)} onClick={() => setServiceValue(screenOff, !serviceValue(screenOff))} /> : null}
                    {canShowPC ? <IconButton icon="&#xE7F8;" label={T.t("PANEL_TV_SHOW_PC")} onClick={() => run("tv.showPC")} /> : null}
                </div>
            ) : null}
            {ready && pictureMode ? (
                <div className="feature-row" title={pictureMode.label}>
                    <div className="feature-icon"><span className="icon vfix">&#xE790;</span></div>
                    <select className="tv-select" aria-label={pictureMode.label} value={serviceValue(pictureMode) ?? ""} onChange={e => setServiceValue(pictureMode, e.target.value)}>
                        {serviceValue(pictureMode) === undefined ? <option value="">{pictureMode.label}</option> : null}
                        {(pictureMode.options ?? []).map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                </div>
            ) : null}
            {ready && peakLight ? (
                <div className="feature-row" title={peakLight.label}>
                    <div className="feature-icon"><span className="icon vfix">&#xE706;</span></div>
                    <select className="tv-select" aria-label={peakLight.label} value={serviceValue(peakLight) ?? ""} onChange={e => setServiceValue(peakLight, e.target.value)}>
                        {(peakLight.options ?? []).some(option => option.value === serviceValue(peakLight)) ? null : <option value="">{peakLight.label}</option>}
                        {(peakLight.options ?? []).map(option => <option key={option.value} value={option.value}>{peakLight.label}: {option.label}</option>)}
                    </select>
                </div>
            ) : null}
            {ready && soundMode ? (
                <div className="feature-row" title={soundMode.label}>
                    <div className="feature-icon"><span className="icon vfix">&#xE8D6;</span></div>
                    <select className="tv-select" aria-label={soundMode.label} value={serviceValue(soundMode) ?? ""} onChange={e => setServiceValue(soundMode, e.target.value)}>
                        {(soundMode.options ?? []).some(option => option.value === serviceValue(soundMode)) ? null : <option value="">{soundMode.label}</option>}
                        {(soundMode.options ?? []).map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                </div>
            ) : null}
            {showRemote ? (
                <div className="tv-remote" role="group" aria-label={T.t("PANEL_TV_REMOTE")}>
                    {REMOTE_BUTTONS.map(({ button, icon, label }) => <div key={button} className={`tv-remote-${button}`}><IconButton icon={icon} label={T.t(label)} onClick={() => run("tv.remote", { button })} /></div>)}
                </div>
            ) : null}
            {showAmbilight && ambilightMode ? (
                <div className="tv-sheet ambilight-sheet" role="group" aria-label={ambilightMode.label || T.t("PANEL_TV_AMBILIGHT")}>
                    <div className="tv-sheet-header">
                        <span>{ambilightMode.label || T.t("PANEL_TV_AMBILIGHT")}</span>
                    </div>
                    <div className="ambilight-group">
                        <div className="ambilight-chips">
                            {(ambilightMode.options ?? []).map(option => (
                                <button type="button" key={option.value} className="ambilight-chip" aria-pressed={serviceValue(ambilightMode) === option.value} onClick={() => setServiceValue(ambilightMode, option.value)}>{option.label}</button>
                            ))}
                        </div>
                    </div>
                    {ambilightLevel && typeof serviceValue(ambilightLevel) === "number" ? (
                        <div className="feature-row" title={ambilightLevel.label}>
                            <div className="feature-icon"><span className="icon vfix">&#xE793;</span></div>
                            <Slider label={ambilightLevel.label} level={serviceValue(ambilightLevel)} min={ambilightLevel.min ?? 0} max={ambilightLevel.max ?? 10} onChange={value => sendServiceValue({ id: ambilightLevel.id, value })} scrollAmount={ambilightLevel.step || 1} syncLevel={true} />
                        </div>
                    ) : null}
                </div>
            ) : null}
            {showAmbilight && !ambilightMode ? (
                <div className="tv-sheet ambilight-sheet" role="group" aria-label={T.t("PANEL_TV_AMBILIGHT")}>
                    <div className="tv-sheet-header">
                        <span>{T.t("PANEL_TV_AMBILIGHT")}</span>
                        <button type="button" role="switch" aria-checked={!!tv.ambilight} className="tv-switch" onClick={() => run("tv.ambilight", { on: !tv.ambilight })}>
                            <span className="tv-switch-label">{tv.ambilight ? T.t("PANEL_TV_AMBILIGHT_ON") : T.t("PANEL_TV_AMBILIGHT_OFF")}</span>
                            <span className="tv-switch-track"><span className="tv-switch-thumb"></span></span>
                        </button>
                    </div>
                    {tv.ambilightStyles?.length ? AMBILIGHT_GROUPS.map(({ group, label }) => {
                        const styles = tv.ambilightStyles.filter(style => style.group === group)
                        if (!styles.length) return null
                        return (
                            <div className="ambilight-group" key={group}>
                                <div className="ambilight-group-label">{T.t(label)}</div>
                                <div className="ambilight-chips">
                                    {styles.map(style => {
                                        const current = (tv.ambilight && tv.ambilightStyle === style.id)
                                        return <button type="button" key={style.id} className="ambilight-chip" aria-pressed={current} onClick={() => run("tv.ambilightStyle", { id: style.id })}>{style.name}</button>
                                    })}
                                </div>
                            </div>
                        )
                    }) : null}
                </div>
            ) : null}
            {isOn && tv.volume !== null ? (
                <div className="feature-row" title={T.t("PANEL_TV_VOLUME")}>
                    <div className="feature-icon">
                        <IconButton icon={tv.muted ? "&#xE74F;" : "&#xE767;"} label={tv.muted ? T.t("PANEL_TV_UNMUTE") : T.t("PANEL_TV_MUTE")} active={!!tv.muted} disabledReason={keysOffReason} onClick={() => run("tv.toggleMute")} />
                    </div>
                    <Slider label={T.t("PANEL_TV_VOLUME")} level={tv.volume} min={tv.volumeMin} max={tv.volumeMax} onChange={sendVolume} scrollAmount={1} syncLevel={true} />
                </div>
            ) : null}
            {ready && serviceVolume && serviceValue(serviceVolume) !== undefined ? (
                <div className="feature-row" title={serviceVolume.label || T.t("PANEL_TV_VOLUME")}>
                    <div className="feature-icon">
                        {serviceMute ? (
                            <IconButton icon={serviceValue(serviceMute) ? "&#xE74F;" : "&#xE767;"} label={serviceValue(serviceMute) ? T.t("PANEL_TV_UNMUTE") : T.t("PANEL_TV_MUTE")} active={!!serviceValue(serviceMute)} onClick={() => setServiceValue(serviceMute, !serviceValue(serviceMute))} />
                        ) : <span className="icon vfix">&#xE767;</span>}
                    </div>
                    <Slider label={serviceVolume.label || T.t("PANEL_TV_VOLUME")} level={serviceValue(serviceVolume)} min={serviceVolume.min ?? 0} max={serviceVolume.max ?? 100} onChange={value => sendServiceValue({ id: serviceVolume.id, value })} scrollAmount={serviceVolume.step || 1} syncLevel={true} />
                </div>
            ) : null}
            {ready && ownBrightness && serviceValue(ownBrightness) !== undefined ? (
                <div className="feature-row" title={T.t("PANEL_TV_BRIGHTNESS_TIP", ownBrightness.label)}>
                    <div className="feature-icon"><span className="icon vfix">&#xE706;</span></div>
                    <Slider label={ownBrightness.label || T.t("PANEL_TV_BRIGHTNESS")} level={serviceValue(ownBrightness)} min={ownBrightness.min ?? 0} max={ownBrightness.max ?? 100} onChange={sendBrightness} scrollAmount={window.settings?.scrollFlyoutAmount} syncLevel={true} />
                </div>
            ) : null}
            {display?.active && !ownBrightness ? (
                <div className="feature-row" title={T.t("PANEL_TV_DIM")}>
                    <div className="feature-icon"><span className="icon vfix">&#xE706;</span></div>
                    <Slider label={T.t("PANEL_TV_DIM")} level={display.dim} min={5} max={100} onChange={sendDim} scrollAmount={window.settings?.scrollFlyoutAmount} syncLevel={true} />
                </div>
            ) : null}
            {display?.active && !ownBrightness && display.dimLimitedTo ?<PanelStatus text={T.t("PANEL_DIM_LIMITED", display.dimLimitedTo)} details={T.t("PANEL_DIM_LIMITED_NOTE")} /> : null}
            {display?.mirroredWith?.length ? <PanelStatus text={T.t("SETTINGS_DISPLAYS_MIRRORED", display.mirroredWith.join(", "))} details={T.t("PANEL_TV_MIRROR_NOTE", display.mirroredWith.join(", "))} /> : null}
            {tv.disconnectedAutomatically ? <PanelStatus text={T.t("PANEL_TV_AUTO_SHORT")} details={T.t("PANEL_TV_AUTO_NOTE")} /> : null}
            {tv.api === "unauthorized" ? <PanelStatus severity="warning" text={T.t("PANEL_TV_UNAUTHORIZED_SHORT")} details={T.t("PANEL_TV_UNAUTHORIZED")} /> : null}
            {isOn && tv.api === "down" ? (service
                ? <PanelStatus severity="warning" text={T.t("PANEL_TV_USING_SERVICE")} details={T.t("PANEL_TV_USING_SERVICE_NOTE")} />
                : <PanelStatus severity="warning" text={tv.backupPaired ? T.t("PANEL_TV_USING_BACKUP") : T.t("PANEL_TV_UNAVAILABLE")} details={tv.backupPaired ? T.t("PANEL_TV_USING_BACKUP_NOTE") : T.t("PANEL_TV_API_DOWN")} />) : null}
            {tv.standbyFailure ? (
                <PanelStatus
                    severity="error"
                    text={T.t("PANEL_TV_OFF_FAILED_SHORT", failedAt)}
                    details={T.t(tv.standbyFailure.reason === "sleep" ? "PANEL_TV_SLEEP_FAILED" : "PANEL_TV_SHUTDOWN_FAILED", failedAt)}
                    dismissLabel={T.t("PANEL_TV_DISMISS")}
                    onDismiss={() => run("tv.dismissStandbyFailure")} />
            ) : null}
            {error ? <PanelStatus severity="error" text={error} dismissLabel={T.t("PANEL_TV_DISMISS")} onDismiss={() => setError(false)} /> : null}
        </div>
    )
}
