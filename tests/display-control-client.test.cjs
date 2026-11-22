// Tests DisplayControlClient against a small fake display control service that runs in
// this process (HTTP + a minimal WebSocket server, text frames only).

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const net = require('node:net')
const crypto = require('node:crypto')
const path = require('node:path')
const { DisplayControlClient } = require(path.join(__dirname, '..', 'src', 'DisplayControlClient'))

const TOKEN = 'test-token-0123456789abcdef'
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function until(check, ms = 2000) {
    const giveUpAt = Date.now() + ms
    while (Date.now() < giveUpAt) {
        if (check()) return true
        await wait(10)
    }
    return check()
}

function wsFrame(text) {
    const data = Buffer.from(text)
    const header = (data.length < 126
        ? Buffer.from([0x81, data.length])
        : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]))
    return Buffer.concat([header, data])
}

function fakeService({ allowSocket = true, port = 0 } = {}) {
    const controls = [
        { id: 'input', role: 'input', type: 'enum', label: 'Input', writable: true, options: [{ value: 'hdmi1', label: 'HDMI 1' }, { value: 'hdmi2', label: 'HDMI 2' }, { value: 'other', label: 'Other' }] },
        { id: 'light', role: 'brightness', type: 'range', label: 'Light', writable: true, min: 0, max: 100, step: 1 },
        { id: 'mode', role: 'picture_mode', type: 'enum', label: 'Mode', writable: true, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
        { id: 'mute', role: 'mute', type: 'toggle', label: 'Mute', writable: true },
        { id: 'signal', role: 'signal', type: 'sensor', label: 'Signal', writable: false },
        { id: 'key', role: 'remote_key', type: 'action', label: 'Key', args: { key: { options: [{ value: 'up', label: 'Up' }] } } }
    ]
    const state = { rev: 1, values: { input: 'hdmi1', light: 70, mode: 'a', mute: false, signal: { present: true } } }
    const sockets = new Set()
    const requests = []
    const actions = []
    const service = {
        state, requests, actions, sockets,
        // Set to delay PUT replies, like a display that takes a while
        putDelayMs: 0,
        // A change made on the display itself
        change(values) {
            Object.assign(state.values, values)
            state.rev++
            service.broadcast({ type: 'state', rev: state.rev, values })
        },
        broadcast(message) {
            for (const socket of sockets) socket.write(wsFrame(JSON.stringify(message)))
        }
    }

    const send = (res, status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
    }

    const server = http.createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`)
        if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { error: { code: 'unauthorized', message: 'token required' } })
        let body = ''
        req.on('data', chunk => body += chunk)
        req.on('end', async () => {
            const parsed = body ? JSON.parse(body) : {}
            if (req.method === 'GET' && req.url === '/v1/info') return send(res, 200, { id: 'fake', name: 'Fake display', model: 'X1', schema_version: 1, service_version: '0.0.1' })
            if (req.method === 'GET' && req.url === '/v1/capabilities') return send(res, 200, { schema_version: 1, capabilities_rev: 1, controls })
            if (req.method === 'GET' && req.url === '/v1/state') return send(res, 200, state)
            const control = req.url.match(/^\/v1\/controls\/(\w+)$/)
            if (req.method === 'PUT' && control) {
                if (service.putDelayMs) await wait(service.putDelayMs)
                state.values[control[1]] = parsed.value
                state.rev++
                service.broadcast({ type: 'state', rev: state.rev, values: { [control[1]]: parsed.value } })
                return send(res, 200, { ok: true, value: parsed.value })
            }
            const action = req.url.match(/^\/v1\/actions\/(\w+)$/)
            if (req.method === 'POST' && action) {
                actions.push({ id: action[1], args: parsed.args })
                return send(res, 200, { ok: true })
            }
            send(res, 404, { error: { code: 'not_found', message: 'no such route' } })
        })
    })

    server.on('upgrade', (req, socket) => {
        const url = new URL(req.url, 'http://x')
        if (!allowSocket || url.pathname !== '/v1/events' || url.searchParams.get('token') !== TOKEN) {
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
            return
        }
        const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
        socket.on('error', () => sockets.delete(socket))
        // Client frames (pongs, close) are ignored; a close frame just ends it
        socket.on('data', data => {
            if ((data[0] & 0x0f) === 0x8) socket.end()
        })
        socket.write(wsFrame(JSON.stringify({ type: 'hello', rev: state.rev, values: state.values })))
    })

    return new Promise(resolve => server.listen(port, '127.0.0.1', () => {
        service.port = server.address().port
        service.close = () => new Promise(done => {
            for (const socket of sockets) socket.destroy()
            server.closeAllConnections?.()
            server.close(() => done())
        })
        resolve(service)
    }))
}

const fastTiming = { retryMs: [40, 80, 160], unauthorizedRetryMs: 10000, pollMs: 100, heartbeatMs: 10000, writeHoldMs: 150, minWriteGapMs: 20, requestTimeoutMs: 1000 }

function makeClient(service, options = {}) {
    const logs = []
    const client = new DisplayControlClient({ host: '127.0.0.1', port: service.port, token: TOKEN, log: (event, fields) => logs.push({ event, ...fields }), timing: fastTiming, ...options })
    client.logs = logs
    return client
}

test('connects, reads everything, and follows pushed changes', async () => {
    const service = await fakeService()
    const client = makeClient(service)
    try {
        client.start()
        assert.ok(await until(() => client.connected))
        assert.equal(client.info.name, 'Fake display')
        assert.equal(client.controlFor('brightness').id, 'light')
        assert.equal(client.value('input'), 'hdmi1')
        assert.ok(await until(() => client.socketOpen))

        const pushed = []
        client.on('state', changed => pushed.push(changed))
        service.change({ input: 'other' })
        assert.ok(await until(() => client.value('input') === 'other'))
        assert.deepEqual(pushed.at(-1), { input: 'other' })
    } finally {
        client.stop()
        await service.close()
    }
    assert.equal(client.status, 'off')
})

test('a wrong token is reported, values are dropped and it is not retried in a loop', async () => {
    const service = await fakeService()
    const client = new DisplayControlClient({ host: '127.0.0.1', port: service.port, token: 'wrong-token-value', timing: fastTiming })
    try {
        client.start()
        assert.ok(await until(() => client.status === 'unauthorized'))
        await wait(300)
        assert.equal(service.requests.length, 1)
        assert.deepEqual(client.values, {})
        assert.throws(() => client.setControl('light', 10), /refused the token/)
    } finally {
        client.stop()
        await service.close()
    }
})

test('an unreachable service is offline and retried with backoff', async () => {
    let attempts = 0
    const dead = net.createServer(socket => { attempts++; socket.destroy() })
    await new Promise(resolve => dead.listen(0, '127.0.0.1', resolve))
    const logs = []
    const client = new DisplayControlClient({ host: '127.0.0.1', port: dead.address().port, token: TOKEN, log: (event, fields) => logs.push({ event, ...fields }), timing: fastTiming })
    try {
        client.start()
        assert.ok(await until(() => client.status === 'offline'))
        await wait(500)
        // 0 + 40 + 80 + 160 + 160 ... gives at most about 5 attempts in this time
        assert.ok(attempts >= 2 && attempts <= 6, `attempts: ${attempts}`)
        // Only the change to offline is logged, not every attempt
        assert.equal(logs.filter(entry => entry.status === 'offline').length, 1)
        assert.throws(() => client.setControl('light', 10), /isn't connected/)
    } finally {
        client.stop()
        await new Promise(resolve => dead.close(resolve))
    }
})

test('comes back once the service returns', async () => {
    const service = await fakeService()
    const port = service.port
    await service.close()
    const client = new DisplayControlClient({ host: '127.0.0.1', port, token: TOKEN, timing: fastTiming })
    let revived
    try {
        client.start()
        assert.ok(await until(() => client.status === 'offline'))
        revived = await fakeService({ port })
        client.retrySoon()
        assert.ok(await until(() => client.connected, 3000))
    } finally {
        client.stop()
        await revived?.close()
    }
})

test('slider moves are coalesced into few writes, ending on the last value', async () => {
    const service = await fakeService()
    service.putDelayMs = 60
    const client = makeClient(service)
    try {
        client.start()
        assert.ok(await until(() => client.connected))
        const sends = []
        for (let level = 10; level <= 50; level += 4) sends.push(client.setControl('light', level))
        // Shown at once, before the display has it
        assert.equal(client.value('light'), 50)
        await Promise.all(sends)
        const puts = service.requests.filter(request => request.startsWith('PUT'))
        assert.ok(puts.length <= 3, `puts: ${puts.length}`)
        assert.equal(service.state.values.light, 50)
        assert.equal(client.value('light'), 50)
    } finally {
        client.stop()
        await service.close()
    }
})

test('a stale reading right after a write is ignored, then the display is believed again', async () => {
    const service = await fakeService()
    const client = makeClient(service)
    try {
        client.start()
        assert.ok(await until(() => client.socketOpen))
        await client.setControl('light', 40)
        // The display reports its old value once, as a TV polling itself would
        service.broadcast({ type: 'state', rev: 99, values: { light: 70 } })
        await wait(40)
        assert.equal(client.value('light'), 40)
        // A real change on the display after the hold counts
        await wait(250)
        service.change({ light: 55 })
        assert.ok(await until(() => client.value('light') === 55))
    } finally {
        client.stop()
        await service.close()
    }
})

test('without the WebSocket it falls back to polling', async () => {
    const service = await fakeService({ allowSocket: false })
    const client = makeClient(service)
    try {
        client.start()
        assert.ok(await until(() => client.connected))
        service.state.values.mode = 'b'
        assert.ok(await until(() => client.value('mode') === 'b', 1500))
        assert.equal(client.socketOpen, false)
    } finally {
        client.stop()
        await service.close()
    }
})

test('values are checked against the capabilities, and actions go through', async () => {
    const service = await fakeService()
    const client = makeClient(service)
    try {
        client.start()
        assert.ok(await until(() => client.connected))
        assert.throws(() => client.setControl('mode', 'nope'), /no option/)
        assert.throws(() => client.setControl('signal', 1), /can't be changed/)
        assert.throws(() => client.setControl('missing', 1), /no such control/)
        assert.equal(await client.setControl('light', 140), 100)
        assert.equal(await client.setControl('mute', 1), true)
        assert.equal(client.actionAccepts('key', 'key', 'up'), true)
        assert.equal(client.actionAccepts('key', 'key', 'power'), false)
        await assert.rejects(client.runAction('key', { key: 'power' }), /accepted values/)
        await client.runAction('key', { key: 'up' })
        assert.deepEqual(service.actions, [{ id: 'key', args: { key: 'up' } }])
    } finally {
        client.stop()
        await service.close()
    }
})

test('test() checks other settings without touching the running client', async () => {
    const service = await fakeService()
    const client = makeClient(service)
    try {
        assert.equal((await client.test()).status, 'connected')
        assert.equal((await client.test({ token: 'nope' })).status, 'unauthorized')
        assert.equal(client.status, 'off')
    } finally {
        await service.close()
    }
})

test('the token never shows up in logs or errors', async () => {
    const service = await fakeService({ allowSocket: false })
    const client = makeClient(service)
    try {
        client.start()
        assert.ok(await until(() => client.connected))
        await service.close()
        assert.ok(await until(() => client.status === 'offline', 2000))
        const text = JSON.stringify(client.logs) + `${client.lastError}` + JSON.stringify(client.getState())
        assert.ok(!text.includes(TOKEN))
        assert.equal(client.scrub(`ws://h/?token=${TOKEN}`), 'ws://h/?token=***')
    } finally {
        client.stop()
    }
})
