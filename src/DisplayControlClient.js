// Client for a display control service: a small HTTP + JSON API with a WebSocket for
// changes, which a display (such as a TV) can run itself. It knows nothing about any
// brand. What the display offers comes from /v1/capabilities, and widgets are bound
// to each control's "role" (brightness, input, volume, ...).
//
//   GET  /v1/info                 { id, name, model, schema_version, service_version }
//   GET  /v1/capabilities         { capabilities_rev, controls: [{ id, role, type, ... }] }
//   GET  /v1/state                { rev, values: { <control id>: value } }
//   PUT  /v1/controls/<id>        { value }            -> { ok, value }
//   POST /v1/actions/<id>         { args }             -> { ok }
//   WS   /v1/events?token=...     hello / state / capabilities_changed messages
//
// Every request carries "Authorization: Bearer <token>". The token is never logged,
// and is scrubbed from any error text that could contain it.

const { EventEmitter } = require("events")
const http = require("http")

const DEFAULT_PORT = 8481
const REQUEST_TIMEOUT_MS = 4000
// While the WebSocket is down, the state is read this often instead
const POLL_MS = 10000
// While it's up, the state is still read now and then, in case a change was missed or
// the connection died without closing
const HEARTBEAT_MS = 60000
// Waits between attempts while the service can't be reached, ending on the last one
const RETRY_MS = [2000, 5000, 10000, 30000, 60000]
const UNAUTHORIZED_RETRY_MS = 5 * 60 * 1000
// After a value is sent, readings that differ from it are ignored for this long, since
// the display may report its old value before it has applied the new one
const WRITE_HOLD_MS = 3000
const MIN_WRITE_GAP_MS = 200

class DisplayControlError extends Error {
    constructor(message, { status = null, code = null } = {}) {
        super(message)
        this.name = "DisplayControlError"
        this.status = status
        this.code = code
    }
}

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b)

class DisplayControlClient extends EventEmitter {
    // status: "off" (not set up), "connecting", "connected", "offline" or "unauthorized"
    constructor({ host = "", port = DEFAULT_PORT, token = "", log = () => { }, WebSocketImpl = globalThis.WebSocket, timing = {} } = {}) {
        super()
        this.log = log
        this.WebSocketImpl = WebSocketImpl
        this.timing = { requestTimeoutMs: REQUEST_TIMEOUT_MS, pollMs: POLL_MS, heartbeatMs: HEARTBEAT_MS, retryMs: RETRY_MS, unauthorizedRetryMs: UNAUTHORIZED_RETRY_MS, writeHoldMs: WRITE_HOLD_MS, minWriteGapMs: MIN_WRITE_GAP_MS, ...timing }
        this.host = host
        this.port = port
        this.token = token
        this.running = false
        this.status = "off"
        this.lastError = null
        this.info = null
        this.controls = []
        this.capabilitiesRev = null
        this.values = {}
        this.rev = null
        this.failures = 0
        this.retryTimer = null
        this.pollTimer = null
        this.socket = null
        this.socketFailures = 0
        this.socketRetryTimer = null
        this.connectingSince = 0
        // id -> { value (latest wanted), sending, sentValue, holdUntil, waiters }
        this.writes = new Map()
    }

    get configured() {
        return !!(this.host && this.token)
    }

    get connected() {
        return this.status === "connected"
    }

    // Changing any of these starts over
    configure({ host, port, token }) {
        const next = { host: host ?? this.host, port: Number(port) || DEFAULT_PORT, token: token ?? this.token }
        if (next.host === this.host && next.port === this.port && next.token === this.token) return
        Object.assign(this, next)
        if (this.running) {
            this.stop()
            this.start()
        }
    }

    start() {
        this.running = true
        if (!this.configured) return this.setStatus("off")
        this.setStatus("connecting")
        this.refresh()
    }

    stop() {
        this.running = false
        clearTimeout(this.retryTimer)
        clearTimeout(this.pollTimer)
        clearTimeout(this.socketRetryTimer)
        this.retryTimer = this.pollTimer = this.socketRetryTimer = null
        this.closeSocket()
        this.failures = 0
        this.socketFailures = 0
        this.setStatus("off")
    }

    // Tries again now instead of waiting out the backoff, such as when the display has
    // just been seen turning on. Does nothing while a connection is up or under way.
    retrySoon() {
        if (!this.running || !this.configured || this.connected || this.refreshing) return
        clearTimeout(this.retryTimer)
        this.retryTimer = null
        this.refresh()
    }

    setStatus(status, error = null) {
        const message = (error ? this.scrub(error.message) : null)
        if (status === this.status && message === this.lastError) return
        const previous = this.status
        this.status = status
        this.lastError = message
        if (status !== previous) this.log("service.status", { status, previous, ...(message ? { error: message } : {}) })
        if (status === "off" || status === "offline" || status === "unauthorized") {
            this.values = {}
            this.rev = null
        }
        this.emit("status", status)
    }

    // An error from the network stack could quote the address, and the WebSocket's
    // address holds the token
    scrub(text) {
        const value = `${text ?? ""}`
        return (this.token ? value.split(this.token).join("***") : value)
    }

    //
    // HTTP
    //

    request(method, path, body) {
        return new Promise((resolve, reject) => {
            if (!this.configured) return reject(new DisplayControlError("The display service isn't set up.", { code: "not_configured" }))
            const data = (body === undefined ? undefined : JSON.stringify(body))
            const req = http.request({
                host: this.host,
                port: this.port,
                method,
                path,
                timeout: this.timing.requestTimeoutMs,
                headers: {
                    Authorization: `Bearer ${this.token}`,
                    Accept: "application/json",
                    ...(data === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) })
                }
            }, res => {
                let text = ""
                res.setEncoding("utf8")
                res.on("data", chunk => {
                    text += chunk
                    if (text.length > 1024 * 1024) req.destroy(new DisplayControlError("Reply too large", { code: "too_large" }))
                })
                res.on("end", () => {
                    let json = null
                    try {
                        json = (text.trim() ? JSON.parse(text) : null)
                    } catch (e) { }
                    if (res.statusCode >= 200 && res.statusCode < 300) return resolve(json)
                    const message = json?.error?.message ?? `HTTP ${res.statusCode}`
                    reject(new DisplayControlError(this.scrub(`${method} ${path}: ${message}`), { status: res.statusCode, code: json?.error?.code ?? null }))
                })
            })
            req.on("timeout", () => req.destroy(new DisplayControlError(`${method} ${path} timed out`, { code: "timeout" })))
            req.on("error", e => reject(e instanceof DisplayControlError ? e : new DisplayControlError(this.scrub(`${method} ${path}: ${e.code ?? e.message}`), { code: e.code ?? "network" })))
            req.end(data)
        })
    }

    // Reads everything again. Errors only change the status, so callers can ignore them.
    async refresh() {
        if (this.refreshing) return this.refreshing
        this.refreshing = (async () => {
            try {
                const info = await this.request("GET", "/v1/info")
                const capabilities = await this.request("GET", "/v1/capabilities")
                const state = await this.request("GET", "/v1/state")
                if (!this.running) return
                this.info = info
                this.setCapabilities(capabilities)
                this.applyValues(state?.values ?? {}, { full: true, rev: state?.rev, source: "read" })
                this.failures = 0
                this.setStatus("connected")
                this.openSocket()
                this.schedulePoll()
            } catch (e) {
                if (this.running) this.handleFailure(e)
            } finally {
                this.refreshing = null
            }
        })()
        return this.refreshing
    }

    setCapabilities(capabilities) {
        const controls = (Array.isArray(capabilities?.controls) ? capabilities.controls.filter(control => control && typeof control.id === "string") : [])
        const changed = !sameValue(controls, this.controls)
        this.controls = controls
        this.capabilitiesRev = capabilities?.capabilities_rev ?? null
        if (changed) this.emit("capabilities", controls)
    }

    handleFailure(e) {
        this.closeSocket()
        clearTimeout(this.pollTimer)
        this.pollTimer = null
        if (e.status === 401 || e.status === 403) {
            this.setStatus("unauthorized", e)
            return this.scheduleRetry(this.timing.unauthorizedRetryMs)
        }
        this.failures++
        this.setStatus("offline", e)
        const waits = this.timing.retryMs
        this.scheduleRetry(waits[Math.min(this.failures, waits.length) - 1])
    }

    scheduleRetry(ms) {
        clearTimeout(this.retryTimer)
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null
            if (this.running) this.refresh()
        }, ms)
        this.retryTimer.unref?.()
    }

    // Reads the state on a timer: often while there are no pushed changes, rarely while there are
    schedulePoll() {
        clearTimeout(this.pollTimer)
        if (!this.running || !this.connected) return
        const ms = (this.socketOpen ? this.timing.heartbeatMs : this.timing.pollMs)
        this.pollTimer = setTimeout(async () => {
            this.pollTimer = null
            if (!this.running || !this.connected) return
            try {
                await this.readState()
                this.schedulePoll()
            } catch (e) {
                if (this.running) this.handleFailure(e)
            }
        }, ms)
        this.pollTimer.unref?.()
    }

    async readState() {
        const state = await this.request("GET", "/v1/state")
        this.applyValues(state?.values ?? {}, { full: true, rev: state?.rev, source: "read" })
        return this.values
    }

    // Changes from the display. While a value sent from here is being applied, other
    // readings of that control are left out, and one matching it counts as its echo.
    applyValues(values, { full = false, rev = null, source = "event" } = {}) {
        const now = Date.now()
        const changed = {}
        const incoming = (full ? { ...values } : values)
        if (full) {
            for (const id of Object.keys(this.values)) {
                if (!(id in incoming)) incoming[id] = undefined
            }
        }
        for (const [id, value] of Object.entries(incoming)) {
            const write = this.writes.get(id)
            if (write && (write.sending || now < write.holdUntil)) {
                if (!sameValue(value, write.value)) continue
            }
            if (sameValue(this.values[id], value)) continue
            if (value === undefined) {
                delete this.values[id]
            } else {
                this.values[id] = value
            }
            changed[id] = value
        }
        if (rev !== null && rev !== undefined) this.rev = rev
        if (Object.keys(changed).length) this.emit("state", changed, { source })
        return changed
    }

    //
    // WebSocket
    //

    get socketOpen() {
        return !!this.socket?.isOpen
    }

    openSocket() {
        if (this.socket || !this.WebSocketImpl || !this.running) return
        const url = `ws://${this.host.includes(":") ? `[${this.host}]` : this.host}:${this.port}/v1/events?token=${encodeURIComponent(this.token)}`
        let socket
        try {
            socket = new this.WebSocketImpl(url)
        } catch (e) {
            return this.handleSocketClosed(null, e)
        }
        const entry = { socket, isOpen: false }
        this.socket = entry
        socket.onopen = () => {
            if (this.socket !== entry) return
            entry.isOpen = true
            this.socketFailures = 0
            this.log("service.events", { open: true })
            this.schedulePoll()
        }
        socket.onmessage = event => {
            if (this.socket !== entry) return
            this.handleMessage(event.data)
        }
        socket.onerror = () => { }
        socket.onclose = () => {
            if (this.socket === entry) this.handleSocketClosed(entry)
        }
    }

    handleMessage(data) {
        let message
        try {
            message = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8"))
        } catch (e) {
            return
        }
        if (message?.type === "hello") {
            this.applyValues(message.values ?? {}, { full: true, rev: message.rev, source: "event" })
        } else if (message?.type === "state") {
            this.applyValues(message.values ?? {}, { rev: message.rev, source: "event" })
        } else if (message?.type === "capabilities_changed" && message.capabilities_rev !== this.capabilitiesRev) {
            this.request("GET", "/v1/capabilities").then(capabilities => this.setCapabilities(capabilities), () => { })
        }
    }

    handleSocketClosed(entry, error = null) {
        const wasOpen = !!entry?.isOpen
        this.socket = null
        if (wasOpen) this.log("service.events", { open: false })
        if (!this.running || !this.connected) return
        // Polling covers for it in the meantime, and backs off like the service itself
        this.socketFailures++
        const waits = this.timing.retryMs
        clearTimeout(this.socketRetryTimer)
        this.socketRetryTimer = setTimeout(() => {
            this.socketRetryTimer = null
            if (this.running && this.connected) this.openSocket()
        }, waits[Math.min(this.socketFailures, waits.length) - 1])
        this.socketRetryTimer.unref?.()
        this.schedulePoll()
        if (error) this.log("service.eventsFailed", { error: this.scrub(error.message) })
    }

    closeSocket() {
        const entry = this.socket
        this.socket = null
        if (!entry) return
        try {
            entry.socket.onopen = entry.socket.onmessage = entry.socket.onclose = null
            entry.socket.onerror = () => { }
            entry.socket.close()
        } catch (e) { }
    }

    //
    // Reading and changing
    //

    // The first control with this role, if the display has one
    controlFor(role) {
        return this.controls.find(control => control.role === role) ?? null
    }

    value(id) {
        return this.values[id]
    }

    getState() {
        return {
            status: this.status,
            error: this.lastError,
            info: this.info,
            controls: this.controls,
            values: this.values,
            rev: this.rev
        }
    }

    requireConnected() {
        if (!this.connected) throw new DisplayControlError(this.status === "unauthorized" ? "The display service refused the token." : "The display service isn't connected.", { code: this.status })
    }

    validate(control, value) {
        if (!control) throw new DisplayControlError("The display has no such control.", { status: 404, code: "unknown_control" })
        if (control.writable === false || control.type === "sensor" || control.type === "action") throw new DisplayControlError(`${control.label ?? control.id} can't be changed.`, { status: 400, code: "read_only" })
        if (control.type === "range") {
            const number = Number(value)
            if (!Number.isFinite(number)) throw new DisplayControlError(`${control.label ?? control.id} needs a number.`, { status: 400, code: "bad_value" })
            const step = control.step || 1
            const stepped = Math.round(number / step) * step
            return Math.min(control.max ?? stepped, Math.max(control.min ?? stepped, stepped))
        }
        if (control.type === "toggle") return !!value
        if (control.type === "enum") {
            if (!control.options?.some(option => option.value === value)) throw new DisplayControlError(`${control.label ?? control.id} has no option "${value}".`, { status: 400, code: "bad_value" })
            return value
        }
        return value
    }

    // Moves arrive faster than a display can take them, so only the latest value of each
    // control is sent, one request at a time. Resolves once that value (or a later one)
    // has been sent.
    setControl(id, value) {
        this.requireConnected()
        const checked = this.validate(this.controls.find(control => control.id === id), value)
        let write = this.writes.get(id)
        if (!write) {
            write = { value: checked, sending: false, holdUntil: 0, waiters: [] }
            this.writes.set(id, write)
        }
        write.value = checked
        // Shown straight away
        if (!sameValue(this.values[id], checked)) {
            this.values[id] = checked
            this.emit("state", { [id]: checked }, { source: "local" })
        }
        const done = new Promise((resolve, reject) => write.waiters.push({ resolve, reject }))
        if (!write.sending) this.sendWrites(id, write)
        return done
    }

    async sendWrites(id, write) {
        write.sending = true
        let error = null
        let result = null
        try {
            while (true) {
                const next = write.value
                result = await this.request("PUT", `/v1/controls/${encodeURIComponent(id)}`, { value: next })
                if (sameValue(write.value, next)) break
                await new Promise(resolve => setTimeout(resolve, this.timing.minWriteGapMs))
            }
        } catch (e) {
            error = e
        }
        write.sending = false
        write.holdUntil = Date.now() + this.timing.writeHoldMs
        const waiters = write.waiters.splice(0)
        if (error) {
            this.writes.delete(id)
            if (!error.status) this.handleFailure(error)
            // What the display has is no longer known, so it's read again
            else this.readState().catch(() => { })
            waiters.forEach(waiter => waiter.reject(error))
            return
        }
        // The display's own reading of it, when it gives one
        if (result && "value" in result && !sameValue(result.value, write.value)) {
            write.value = result.value
            this.applyValues({ [id]: result.value }, { source: "write" })
        }
        waiters.forEach(waiter => waiter.resolve(write.value))
        // Once the hold is over, whatever the display says counts again
        setTimeout(() => {
            if (this.writes.get(id) !== write || write.sending || Date.now() < write.holdUntil) return
            this.writes.delete(id)
            if (this.connected) this.readState().catch(() => { })
        }, this.timing.writeHoldMs + 50).unref?.()
    }

    async runAction(id, args = {}) {
        this.requireConnected()
        const control = this.controls.find(entry => entry.id === id)
        if (!control || control.type !== "action") throw new DisplayControlError("The display has no such action.", { status: 404, code: "unknown_action" })
        for (const [name, spec] of Object.entries(control.args ?? {})) {
            if (spec?.options && args[name] !== undefined && !spec.options.some(option => option.value === args[name])) {
                throw new DisplayControlError(`"${args[name]}" isn't one of the accepted values for ${name}.`, { status: 400, code: "bad_value" })
            }
        }
        try {
            return await this.request("POST", `/v1/actions/${encodeURIComponent(id)}`, { args })
        } catch (e) {
            if (!e.status) this.handleFailure(e)
            throw e
        }
    }

    // Whether the action accepts this value for an argument, going by its capability
    actionAccepts(id, name, value) {
        const control = this.controls.find(entry => entry.id === id && entry.type === "action")
        return !!control?.args?.[name]?.options?.some(option => option.value === value)
    }

    // A one-off check with the given settings, which leaves the running client alone.
    // Resolves with { status, info, controls }.
    async test({ host = this.host, port = this.port, token = this.token } = {}) {
        const probe = new DisplayControlClient({ host, port, token, WebSocketImpl: null, timing: this.timing })
        try {
            const info = await probe.request("GET", "/v1/info")
            const capabilities = await probe.request("GET", "/v1/capabilities")
            return { status: "connected", info, controls: (capabilities?.controls ?? []).length }
        } catch (e) {
            return { status: (e.status === 401 || e.status === 403 ? "unauthorized" : "offline"), error: probe.scrub(e.message) }
        }
    }
}

module.exports = { DisplayControlClient, DisplayControlError, DEFAULT_PORT }
