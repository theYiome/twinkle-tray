import React, { useEffect, useState } from "react"
import Slider from "./Slider"
import { SettingsOption, SettingsChild } from "./SettingsOption"
import { groupModes, refreshRateForResolution } from "../DisplayModes"

const send = (command, args) => window.sendDisplayControl(command, args)

function TVPairing({ T, tv }) {
    const [host, setHost] = useState(tv.host ?? "")
    const [found, setFound] = useState([])
    const [searching, setSearching] = useState(false)
    const [secondsLeft, setSecondsLeft] = useState(0)
    const [pin, setPin] = useState("")
    const [error, setError] = useState(false)

    useEffect(() => {
        if (secondsLeft <= 0) return
        const timeout = setTimeout(() => {
            if (secondsLeft === 1) setError(T.t("SETTINGS_TV_PIN_EXPIRED"))
            setSecondsLeft(secondsLeft - 1)
        }, 1000)
        return () => clearTimeout(timeout)
    }, [secondsLeft])

    const search = async () => {
        setSearching(true)
        setError(false)
        const response = await send("tv.discover")
        setSearching(false)
        if (!response.ok) return setError(response.error)
        setFound(response.result)
        if (response.result.length) {
            setHost(response.result[0].host)
        } else {
            setError(T.t("SETTINGS_TV_NOT_FOUND"))
        }
    }

    const startPairing = async () => {
        setError(false)
        const response = await send("tv.pairStart", { host: host.trim() })
        if (!response.ok) return setError(T.t("SETTINGS_TV_PAIR_FAILED", response.error))
        setPin("")
        setSecondsLeft(response.result)
    }

    const finishPairing = async () => {
        setError(false)
        const response = await send("tv.pairFinish", { pin: pin.trim() })
        if (!response.ok) return setError(T.t("SETTINGS_TV_PAIR_FAILED", response.error))
        setSecondsLeft(0)
    }

    return (
        <SettingsOption title={T.t("SETTINGS_TV_PAIR_TITLE")} description={T.t("SETTINGS_TV_PAIR_DESC")} startExpanded={true} expandable={true}>
            <SettingsChild>
                <div className="input-row display-control-row">
                    <input type="text" value={host} placeholder={T.t("SETTINGS_TV_ADDRESS_PLACEHOLDER")} onChange={e => setHost(e.target.value)} />
                    <a className="button" onClick={search}>{searching ? T.t("SETTINGS_TV_SEARCHING") : T.t("SETTINGS_TV_SEARCH")}</a>
                    <a className="button button-primary" onClick={startPairing}>{T.t("SETTINGS_TV_PAIR")}</a>
                </div>
                {found.map(tvFound => <div key={tvFound.host} className="option-description">{tvFound.apiAvailable ? `${tvFound.name} (${tvFound.host})` : T.t("SETTINGS_TV_API_UNAVAILABLE", tvFound.name, tvFound.host)}</div>)}
                {secondsLeft > 0 ? (
                    <div className="input-row display-control-row">
                        <input type="text" value={pin} autoFocus={true} placeholder={T.t("SETTINGS_TV_PIN_PLACEHOLDER", secondsLeft)} onChange={e => setPin(e.target.value)} onKeyDown={e => { if (e.key === "Enter") finishPairing() }} />
                        <a className="button button-primary" onClick={finishPairing}>{T.t("SETTINGS_TV_CONFIRM")}</a>
                    </div>
                ) : null}
                {error ? <div className="option-description display-control-error">{error}</div> : null}
            </SettingsChild>
        </SettingsOption>
    )
}

function BackupLink({ T, tv }) {
    const [secondsLeft, setSecondsLeft] = useState(0)
    const [pin, setPin] = useState("")
    const [note, setNote] = useState(false)
    const [busy, setBusy] = useState(false)

    useEffect(() => {
        if (secondsLeft <= 0) return
        const timeout = setTimeout(() => {
            if (secondsLeft === 1) setNote(T.t("SETTINGS_TV_PIN_EXPIRED"))
            setSecondsLeft(secondsLeft - 1)
        }, 1000)
        return () => clearTimeout(timeout)
    }, [secondsLeft])

    const validPin = /^\d{4}$/.test(pin.trim())

    const run = async (command, args, onDone) => {
        setBusy(true)
        setNote(false)
        const response = await send(command, args)
        setBusy(false)
        if (!response.ok) return setNote(response.error)
        onDone?.(response.result)
    }
    const button = (label, onClick) => <a className="button" aria-disabled={busy} onClick={busy ? undefined : onClick}>{label}</a>

    const status = (secondsLeft > 0 ? T.t("SETTINGS_TV_BACKUP_PIN_LEFT", secondsLeft) : (tv.backupPaired ? T.t("SETTINGS_TV_BACKUP_ON") : T.t("SETTINGS_TV_BACKUP_DESC")))
    const description = (note ? (secondsLeft > 0 ? `${note} ${status}` : note) : status)

    return (
        <SettingsOption title={T.t("SETTINGS_TV_BACKUP_TITLE")} description={description} tooltip={T.t("SETTINGS_TV_BACKUP_TIP")} input={(
            secondsLeft > 0 ? (
                <>
                    <input type="text" inputMode="numeric" maxLength={4} size={5} aria-label={T.t("SETTINGS_TV_BACKUP_PIN")} placeholder={T.t("SETTINGS_TV_BACKUP_PIN")} value={pin} onChange={e => setPin(e.target.value)} />
                    {" "}
                    {validPin ? button(T.t("SETTINGS_TV_BACKUP_CONFIRM"), () => run("tv.backupPairFinish", { pin: pin.trim() }, () => { setSecondsLeft(0); setPin(""); setNote(T.t("SETTINGS_TV_BACKUP_PAIRED")) })) : null}
                </>
            ) : tv.backupPaired ? (
                <>
                    {button(T.t("SETTINGS_TV_BACKUP_TEST"), () => run("tv.backupTest", {}, result => setNote(T.t("SETTINGS_TV_BACKUP_SENT", result.ms))))}
                    {" "}
                    {button(T.t("SETTINGS_TV_BACKUP_REMOVE"), () => run("tv.backupRemove"))}
                </>
            ) : button(T.t("SETTINGS_TV_BACKUP_PAIR"), () => run("tv.backupPairStart", {}, seconds => setSecondsLeft(seconds)))
        )} />
    )
}

// The TV's own control service. The token goes to the app and never comes back.
function DisplayService({ T, tv }) {
    const service = tv.service ?? {}
    const [host, setHost] = useState(service.host ?? "")
    const [port, setPort] = useState(service.port ?? "")
    const [token, setToken] = useState("")
    const [note, setNote] = useState(false)
    const [busy, setBusy] = useState(false)

    const run = async (command, args, onDone) => {
        setBusy(true)
        setNote(false)
        const response = await send(command, args)
        setBusy(false)
        if (!response.ok) return setNote({ text: response.error })
        onDone?.(response.result)
    }
    const save = () => run("tv.serviceConfigure", { host, port, ...(token.trim() ? { token } : {}) }, () => setToken(""))
    const test = () => run("tv.serviceTest", { host, port, token }, result => setNote({
        text: T.t(`SETTINGS_TV_SERVICE_TEST_${result.status === "connected" ? "OK" : result.status === "unauthorized" ? "TOKEN" : "OFFLINE"}`, result.info?.name ?? ""),
        tooltip: result.error ?? (result.info ? `${result.info.name} ${result.info.model ?? ""} ${result.info.service_version ?? ""}`.trim() : "")
    }))
    const button = (label, onClick, primary) => <a className={`button${primary ? " button-primary" : ""}`} aria-disabled={busy} onClick={busy ? undefined : onClick}>{label}</a>

    const statusKey = { connected: "ON", connecting: "CONNECTING", offline: "OFFLINE", unauthorized: "TOKEN", off: "OFF" }[service.status] ?? "OFF"
    const status = (!service.tokenSet ? T.t("SETTINGS_TV_SERVICE_DESC") : T.t(`SETTINGS_TV_SERVICE_${statusKey}`, service.name ?? ""))
    const statusTip = [T.t("SETTINGS_TV_SERVICE_TIP"), service.error, service.version ? `v${service.version}` : null].filter(Boolean).join("\n\n")
    const hasBrightness = service.controls?.some(control => control.role === "brightness")

    return (
        <SettingsOption title={T.t("SETTINGS_TV_SERVICE_TITLE")} description={status} tooltip={statusTip} expandable={true} startExpanded={!service.tokenSet || service.status !== "connected"}>
            <SettingsChild>
                <div className="input-row display-control-row">
                    <input type="text" value={host} aria-label={T.t("SETTINGS_TV_SERVICE_ADDRESS")} placeholder={service.defaultHost || T.t("SETTINGS_TV_SERVICE_ADDRESS")} title={T.t("SETTINGS_TV_SERVICE_ADDRESS_TIP")} onChange={e => setHost(e.target.value)} />
                    <input type="number" min="1" max="65535" value={port} aria-label={T.t("SETTINGS_TV_SERVICE_PORT")} placeholder={T.t("SETTINGS_TV_SERVICE_PORT")} style={{ width: "90px" }} onChange={e => setPort(e.target.value)} />
                </div>
                <div className="input-row display-control-row">
                    <input type="password" autoComplete="off" value={token} aria-label={T.t("SETTINGS_TV_SERVICE_TOKEN_FIELD")} placeholder={service.tokenSet ? T.t("SETTINGS_TV_SERVICE_TOKEN_SAVED") : T.t("SETTINGS_TV_SERVICE_TOKEN_FIELD")} title={T.t("SETTINGS_TV_SERVICE_TOKEN_TIP")} onChange={e => setToken(e.target.value)} />
                    {button(T.t("SETTINGS_TV_SERVICE_SAVE"), save, true)}
                    {button(T.t("SETTINGS_TV_SERVICE_TEST"), test)}
                    {service.tokenSet ? button(T.t("SETTINGS_TV_SERVICE_REMOVE"), () => run("tv.serviceConfigure", { token: "" })) : null}
                </div>
                {note ? <div className="option-description" title={note.tooltip || undefined}>{note.text}</div> : null}
            </SettingsChild>
            {hasBrightness ? (
                <SettingsChild title={T.t("SETTINGS_TV_OWN_BRIGHTNESS_TITLE")} tooltip={T.t("SETTINGS_TV_OWN_BRIGHTNESS_TIP")} input={(
                    <div className="inputToggle-generic" data-textside="right">
                        <input type="checkbox" checked={tv.useOwnBrightness} data-checked={tv.useOwnBrightness} onChange={e => send("tv.setOptions", { useOwnBrightness: e.target.checked })} />
                        <div className="text">{tv.useOwnBrightness ? T.t("GENERIC_ON") : T.t("GENERIC_OFF")}</div>
                    </div>
                )} />
            ) : null}
        </SettingsOption>
    )
}

function PairedTV({ T, tv, displays }) {
    const toggle = (setting, checked) => (
        <div className="inputToggle-generic" data-textside="right">
            <input type="checkbox" checked={checked} data-checked={checked} onChange={e => send("tv.setOptions", { [setting]: e.target.checked })} />
            <div className="text">{checked ? T.t("GENERIC_ON") : T.t("GENERIC_OFF")}</div>
        </div>
    )

    return (
        <>
            <SettingsOption title={tv.name || T.t("PANEL_TV_NAME")} description={tv.host} input={<a className="button" onClick={() => send("tv.forget")}>{T.t("SETTINGS_TV_FORGET")}</a>} />
            <SettingsOption title={T.t("SETTINGS_TV_DISPLAY_TITLE")} description={T.t("SETTINGS_TV_DISPLAY_DESC")} input={(
                <select value={tv.displayPath} onChange={e => send("tv.setOptions", { displayPath: e.target.value })}>
                    <option value="">{T.t("SETTINGS_TV_DISPLAY_NONE")}</option>
                    {displays.map(display => <option key={display.devicePath} value={display.devicePath}>{display.name}</option>)}
                </select>
            )} />
            <SettingsOption title={T.t("SETTINGS_TV_WAKE_TITLE")} description={T.t("SETTINGS_TV_WAKE_DESC")} tooltip={T.t("SETTINGS_TV_WAKE_TIP")} input={toggle("wakeOnStartup", tv.wakeOnStartup)} />
            <SettingsOption title={T.t("SETTINGS_TV_STANDBY_TITLE")} description={T.t("SETTINGS_TV_STANDBY_DESC")} tooltip={T.t("SETTINGS_TV_STANDBY_TIP")} input={toggle("standbyOnShutdown", tv.standbyOnShutdown)} />
            <SettingsOption title={T.t("SETTINGS_TV_SLEEP_TITLE")} description={T.t("SETTINGS_TV_SLEEP_DESC")} tooltip={T.t("SETTINGS_TV_SLEEP_TIP")} input={toggle("followSleep", tv.followSleep)} />
            <SettingsOption title={T.t("SETTINGS_TV_SCREENS_OFF_TITLE")} description={T.t("SETTINGS_TV_SCREENS_OFF_DESC")} tooltip={T.t("SETTINGS_TV_SCREENS_OFF_TIP")} input={(
                <select value={tv.screensOffStandbyMinutes} onChange={e => send("tv.setOptions", { screensOffStandbyMinutes: parseInt(e.target.value) })}>
                    <option value={0}>{T.t("GENERIC_OFF")}</option>
                    {[1, 5, 15, 30].map(minutes => <option key={minutes} value={minutes}>{T.t("SETTINGS_TV_SCREENS_OFF_MINUTES", minutes)}</option>)}
                </select>
            )} />
            <SettingsOption title={T.t("SETTINGS_TV_AUTO_TITLE")} description={T.t("SETTINGS_TV_AUTO_DESC")} tooltip={T.t("SETTINGS_TV_AUTO_TIP")} input={toggle("autoDisconnect", tv.autoDisconnect)} />
            <SettingsOption title={T.t("SETTINGS_TV_INPUT_TITLE")} description={T.t("SETTINGS_TV_INPUT_DESC")} tooltip={T.t("SETTINGS_TV_INPUT_TIP")} input={toggle("followInput", tv.followInput)} />
            <DisplayService T={T} tv={tv} />
            <BackupLink T={T} tv={tv} />
            <SettingsOption title={T.t("SETTINGS_TV_LOG_TITLE")} tooltip={T.t("SETTINGS_TV_LOG_TIP")} input={<a className="button" onClick={() => send("tv.openDiagnostics")}>{T.t("SETTINGS_TV_LOG_OPEN")}</a>} />
        </>
    )
}

function DisplayModePicker({ T, display, run }) {
    const [info, setInfo] = useState(null)
    const [secondsLeft, setSecondsLeft] = useState(0)

    // What's on offer depends on the current connection, so it's read again on any change
    useEffect(() => {
        let stale = false
        send("display.modes", { key: display.key }).then(response => {
            if (!stale && response.ok) setInfo(response.result)
        })
        return () => { stale = true }
    }, [display.key, display.bounds?.width, display.bounds?.height, display.modeRevertsAt])

    useEffect(() => {
        if (!display.modeRevertsAt) return setSecondsLeft(0)
        const update = () => setSecondsLeft(Math.max(0, Math.ceil((display.modeRevertsAt - Date.now()) / 1000)))
        update()
        const interval = setInterval(update, 500)
        return () => clearInterval(interval)
    }, [display.modeRevertsAt])

    if (!info?.modes?.length) return null
    const groups = groupModes(info.modes)
    const { current } = info
    const selected = groups.find(group => group.width === current.width && group.height === current.height)
    if (!selected) return null

    return (
        <>
            <SettingsChild title={T.t("SETTINGS_DISPLAYS_MODE_TITLE")} tooltip={T.t("SETTINGS_DISPLAYS_MODE_TIP")} input={(
                <>
                    <select aria-label={T.t("SETTINGS_DISPLAYS_MODE_RESOLUTION")} value={selected.id} onChange={e => {
                        const group = groups.find(entry => entry.id === e.target.value)
                        run("display.setMode", { width: group.width, height: group.height, refreshRate: refreshRateForResolution(group, current.refreshRate) })
                    }}>
                        {groups.map(group => <option key={group.id} value={group.id}>{group.width} × {group.height}</option>)}
                    </select>
                    {" "}
                    <select aria-label={T.t("SETTINGS_DISPLAYS_MODE_REFRESH")} value={current.refreshRate} onChange={e => run("display.setMode", { width: current.width, height: current.height, refreshRate: parseInt(e.target.value) })}>
                        {selected.refreshRates.map(rate => <option key={rate} value={rate}>{rate} Hz</option>)}
                    </select>
                </>
            )} />
            {display.modeRevertsAt ? (
                <SettingsChild title={T.t("SETTINGS_DISPLAYS_MODE_CONFIRM", secondsLeft)} input={(
                    <>
                        <a className="button" onClick={() => run("display.keepMode")}>{T.t("SETTINGS_DISPLAYS_MODE_KEEP")}</a>
                        {" "}
                        <a className="button" onClick={() => run("display.revertMode")}>{T.t("SETTINGS_DISPLAYS_MODE_REVERT")}</a>
                    </>
                )} />
            ) : null}
        </>
    )
}

function DisplayRow({ T, display }) {
    const [error, setError] = useState(false)
    const run = async (command, args) => {
        setError(false)
        const response = await send(command, { key: display.key, ...args })
        if (!response.ok) setError(response.error)
    }

    const status = (!display.active
        ? T.t("SETTINGS_DISPLAYS_OFF")
        : display.mirroredWith.length
            ? T.t("SETTINGS_DISPLAYS_MIRRORED", display.mirroredWith.join(", "))
            : T.t("SETTINGS_DISPLAYS_ON"))

    return (
        <SettingsOption title={display.name} description={status} startExpanded={true} expandable={true} input={(
            <a className="button" onClick={() => run("display.setActive", { active: !display.active })}>{display.active ? T.t("PANEL_TV_DISCONNECT") : T.t("PANEL_TV_CONNECT")}</a>
        )}>
            {display.active ? (
                <SettingsChild title={T.t("SETTINGS_DISPLAYS_DIM_TITLE")} description={T.t("SETTINGS_DISPLAYS_DIM_DESC")} tooltip={T.t("SETTINGS_DISPLAYS_DIM_TIP")}>
                    <Slider level={display.dim} min={5} max={100} onChange={level => run("display.dim", { level })} scrollAmount={2} syncLevel={true} />
                </SettingsChild>
            ) : null}
            {display.active ? (
                <SettingsChild title={T.t("SETTINGS_DISPLAYS_BLACKOUT_TITLE")} tooltip={T.t("SETTINGS_DISPLAYS_BLACKOUT_TIP")} input={(
                    <div className="inputToggle-generic" data-textside="right">
                        <input type="checkbox" checked={display.blackedOut} data-checked={display.blackedOut} onChange={e => run("display.blackout", { on: e.target.checked })} />
                        <div className="text">{display.blackedOut ? T.t("GENERIC_ON") : T.t("GENERIC_OFF")}</div>
                    </div>
                )} />
            ) : null}
            {display.active ? <DisplayModePicker T={T} display={display} run={run} /> : null}
            {display.active && display.hdr !== "unsupported" ? (
                <SettingsChild title={T.t("SETTINGS_DISPLAYS_HDR_TITLE")} description={T.t("SETTINGS_DISPLAYS_HDR_DESC")} tooltip={T.t("SETTINGS_DISPLAYS_HDR_TIP")} input={(
                    <div className="inputToggle-generic" data-textside="right">
                        <input type="checkbox" checked={display.hdr === "on"} data-checked={display.hdr === "on"} onChange={e => run("display.setHDR", { on: e.target.checked })} />
                        <div className="text">{display.hdr === "on" ? T.t("GENERIC_ON") : T.t("GENERIC_OFF")}</div>
                    </div>
                )} />
            ) : null}
            {display.active ? (
                <SettingsChild title={T.t("SETTINGS_DISPLAYS_MOVE_TITLE")}input={<a className="button" onClick={() => run("display.moveWindows")}>{T.t("PANEL_TV_MOVE_WINDOWS")}</a>} />
            ) : null}
            {error ? <SettingsChild description={error} /> : null}
        </SettingsOption>
    )
}

function Layouts({ T, layouts }) {
    const [name, setName] = useState("")
    const [error, setError] = useState(false)
    const run = async (command, args) => {
        setError(false)
        const response = await send(command, args)
        if (!response.ok) setError(response.error)
        return response.ok
    }

    return (
        <SettingsOption title={T.t("SETTINGS_LAYOUTS_TITLE")} description={T.t("SETTINGS_LAYOUTS_DESC")} tooltip={T.t("SETTINGS_LAYOUTS_TIP")} startExpanded={true} expandable={true}>
            <SettingsChild>
                <div className="input-row display-control-row">
                    <input type="text" value={name} placeholder={T.t("SETTINGS_LAYOUTS_NAME_PLACEHOLDER")} onChange={e => setName(e.target.value)} />
                    <a className="button button-primary" onClick={async () => { if (await run("layout.save", { name })) setName("") }}>{T.t("SETTINGS_LAYOUTS_SAVE")}</a>
                </div>
                {error ? <div className="option-description display-control-error">{error}</div> : null}
            </SettingsChild>
            {layouts.map(layout => (
                <SettingsChild key={layout} title={layout} input={(
                    <div className="display-control-row">
                        <a className="button button-primary" onClick={() => run("layout.apply", { name: layout })}>{T.t("SETTINGS_LAYOUTS_APPLY")}</a>
                        <a className="button" onClick={() => run("layout.delete", { name: layout })}>{T.t("GENERIC_DELETE")}</a>
                    </div>
                )} />
            ))}
        </SettingsOption>
    )
}

function NightLightSettings({ T, nightLight }) {
    const notes = []
    if (!nightLight.supported) notes.push({ text: T.t("SETTINGS_NIGHT_LIGHT_UNAVAILABLE_SHORT"), tooltip: T.t("SETTINGS_NIGHT_LIGHT_UNAVAILABLE") })

    return (
        <SettingsOption title={T.t("SETTINGS_NIGHT_LIGHT_TITLE")} description={T.t("SETTINGS_NIGHT_LIGHT_DESC")} tooltip={T.t("SETTINGS_NIGHT_LIGHT_TIP")} expandable={notes.length > 0} startExpanded={true} input={(
            <div className="inputToggle-generic" data-textside="right">
                <input type="checkbox" checked={nightLight.show} data-checked={nightLight.show} onChange={e => send("nightLight.setShown", { show: e.target.checked })} />
                <div className="text">{nightLight.show ? T.t("GENERIC_ON") : T.t("GENERIC_OFF")}</div>
            </div>
        )}>
            {notes.map(note => <SettingsChild key={note.text} description={note.text} tooltip={note.tooltip} />)}
        </SettingsOption>
    )
}

function LocalAPISettings({ T, api }) {
    const [token, setToken] = useState(false)
    const [port, setPort] = useState(api.port)
    const [error, setError] = useState(false)

    const configure = async args => {
        setError(false)
        const response = await send("api.configure", args)
        if (!response.ok) setError(response.error)
    }
    const showToken = async command => {
        const response = await send(command)
        if (response.ok) setToken(response.result)
    }

    return (
        <SettingsOption title={T.t("SETTINGS_API_TITLE")} description={T.t("SETTINGS_API_DESC")} tooltip={T.t("SETTINGS_API_TIP")} expandable={true} startExpanded={api.enabled} input={(
            <div className="inputToggle-generic" data-textside="right">
                <input type="checkbox" checked={api.enabled} data-checked={api.enabled} onChange={e => configure({ enabled: e.target.checked })} />
                <div className="text">{api.enabled ? T.t("GENERIC_ON") : T.t("GENERIC_OFF")}</div>
            </div>
        )}>
            <SettingsChild title={T.t("SETTINGS_API_PORT")} input={<input type="number" min="1024" max="65535" value={port} onChange={e => setPort(e.target.value)} onBlur={() => configure({ port })} />} />
            <SettingsChild title={T.t("SETTINGS_API_TOKEN")} description={token || T.t("SETTINGS_API_TOKEN_HIDDEN")} input={(
                <div className="display-control-row">
                    <a className="button" onClick={() => showToken("api.getToken")}>{T.t("SETTINGS_API_SHOW")}</a>
                    <a className="button" onClick={() => showToken("api.resetToken")}>{T.t("SETTINGS_API_RESET")}</a>
                </div>
            )} />
            <SettingsChild description={`curl -H "Authorization: Bearer <token>" http://127.0.0.1:${api.port}/status`} />
            {api.error || error ? <SettingsChild description={api.error || error} /> : null}
        </SettingsOption>
    )
}

export default function DisplayControlSettings({ T }) {
    const [control, setControl] = useState(window.displayControl)

    useEffect(() => {
        const handleUpdate = e => setControl(e.detail)
        window.addEventListener("displayControlUpdated", handleUpdate)
        window.ipc.send("request-display-control")
        return () => window.removeEventListener("displayControlUpdated", handleUpdate)
    }, [])

    if (!control) return null
    const { tv, displays, layouts, api, nightLight } = control

    return (
        <>
            <div className="pageSection">
                <div className="sectionTitle">{T.t("SETTINGS_TV_TITLE")}</div>
                {tv.paired ? <PairedTV T={T} tv={tv} displays={displays} /> : <TVPairing T={T} tv={tv} />}
            </div>
            <div className="pageSection">
                <div className="sectionTitle">{T.t("GENERIC_ALL_DISPLAYS")}</div>
                {displays.map(display => <DisplayRow key={display.devicePath} T={T} display={display} />)}
            </div>
            <div className="pageSection">
                <NightLightSettings T={T} nightLight={nightLight} />
                <Layouts T={T} layouts={layouts} />
                <LocalAPISettings T={T} api={api} />
            </div>
        </>
    )
}
