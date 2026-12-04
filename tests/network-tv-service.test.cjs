// How NetworkTV uses a display's own control service, with a stand-in for the client
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { NetworkTV } = require(path.join(__dirname, '..', 'src', 'NetworkTV'))

function stubService(values = {}) {
    const service = new EventEmitter()
    Object.assign(service, {
        connected: true, running: false, port: 8481, values, writes: [], actions: [],
        controls: [
            { id: 'input', role: 'input', type: 'enum', writable: true, options: [{ value: 'hdmi1' }, { value: 'hdmi2' }, { value: 'other' }] },
            { id: 'light', role: 'brightness', type: 'range', writable: true, min: 0, max: 100 },
            { id: 'mute', role: 'mute', type: 'toggle', writable: true },
            { id: 'key', role: 'remote_key', type: 'action', args: { key: { options: [{ value: 'volume_up' }, { value: 'up' }] } } }
        ],
        configure(options) { this.configured = options },
        start() { this.running = true },
        stop() { this.running = false },
        retrySoon() { },
        controlFor(role) { return this.controls.find(control => control.role === role) ?? null },
        value(id) { return this.values[id] },
        actionAccepts(id, name, value) { return !!this.controls.find(c => c.id === id)?.args?.[name]?.options.some(o => o.value === value) },
        async setControl(id, value) { this.writes.push({ id, value }); this.values[id] = value; return value },
        async runAction(id, args) { this.actions.push({ id, args }) },
        getState() { return { status: 'connected', error: null, info: { name: 'Stub', service_version: '1' }, controls: this.controls, values: this.values } }
    })
    return service
}

function makeTV(service, config = {}) {
    const store = { host: '192.0.2.10', followInput: false, ...config }
    let token = 'secret-token'
    const tv = new NetworkTV({
        getConfig: () => store,
        setConfig: changes => Object.assign(store, changes),
        loadCredentials: () => null,
        saveCredentials: () => { },
        loadServiceToken: () => token,
        saveServiceToken: value => { token = value },
        displays: { list: async () => [], setActive: async () => { } },
        serviceClient: service
    })
    tv.store = store
    return tv
}

test('the service uses the TV address unless one is given, and the token stays inside', () => {
    const service = stubService()
    const tv = makeTV(service)
    tv.start()
    tv.stop()
    assert.equal(service.configured.host, '192.0.2.10')
    assert.equal(service.configured.token, 'secret-token')
    const state = JSON.stringify(tv.getState())
    assert.ok(!state.includes('secret-token'))
    assert.equal(tv.getState().service.tokenSet, true)
})

test('input "other" counts as the TV showing its own screens, and Show PC goes back', async () => {
    const service = stubService({ input: 'hdmi2' })
    const tv = makeTV(service)
    assert.equal(tv.serviceShowing(), 'pc')
    assert.equal(tv.store.pcInput, 'hdmi2')
    service.values.input = 'other'
    assert.equal(tv.serviceShowing(), 'tv')
    await tv.showPC()
    assert.deepEqual(service.writes.at(-1), { id: 'input', value: 'hdmi2' })
})

test('own brightness follows the setting and the connection', () => {
    const service = stubService({ light: 50 })
    const tv = makeTV(service)
    assert.equal(tv.usesOwnBrightness, true)
    tv.store.useOwnBrightness = false
    assert.equal(tv.usesOwnBrightness, false)
    tv.store.useOwnBrightness = true
    service.connected = false
    assert.equal(tv.usesOwnBrightness, false)
    assert.throws(() => tv.setOwnBrightness(10), /isn't available/)
})

test('remote buttons and mute go through the service', async () => {
    const service = stubService({ mute: false })
    const tv = makeTV(service)
    assert.deepEqual(tv.serviceKey('volumeUp'), { id: 'key', key: 'volume_up' })
    assert.equal(tv.serviceKey('home'), null)
    tv.health.state = 'down'
    await tv.pressButton('up')
    assert.deepEqual(service.actions, [{ id: 'key', args: { key: 'up' } }])
    await tv.toggleMute()
    assert.deepEqual(service.writes.at(-1), { id: 'mute', value: true })
})

test('the service power sensor beats an open Cast port', async () => {
    const { PowerTracker } = require(path.join(__dirname, '..', 'src', 'NetworkTV'))
    const tracker = new PowerTracker()
    tracker.update({ apiReachable: true, castOpen: true, expected: 'on' })
    assert.equal(tracker.state, 'on')
    // Cast still open, but the service says standby: confirmed like any other reading
    assert.equal(tracker.update({ apiReachable: true, castOpen: true, servicePower: 'standby' }), null)
    assert.equal(tracker.update({ apiReachable: true, castOpen: true, servicePower: 'standby' }), 'standby')
    // Nothing usable from the service: the Cast port decides again
    tracker.update({ apiReachable: true, castOpen: true, servicePower: null })
    assert.equal(tracker.update({ apiReachable: true, castOpen: true, servicePower: 'unknown' }), 'on')

    const service = stubService({ power: 'standby' })
    service.controls.push({ id: 'power', role: 'power', type: 'sensor', writable: false })
    const tv = makeTV(service)
    tv.tv = { isOn: async () => true }
    assert.equal(tv.servicePower(), 'standby')
    assert.equal(await tv.isTVOn(), false)
    service.values.power = 'on'
    assert.equal(await tv.isTVOn(), true)
    service.connected = false
    assert.equal(tv.servicePower(), null)
    tv.tv.isOn = async () => false
    assert.equal(await tv.isTVOn(), false, 'not connected: the Cast port')
})

test('a PC going to sleep leaves a TV the service calls standby alone', () => {
    const service = stubService({ power: 'standby' })
    service.controls.push({ id: 'power', role: 'power', type: 'sensor', writable: false })
    const tv = makeTV(service)
    tv.tracker.state = 'on'          // what an open Cast port made of a TV in standby on 2026-12-03
    tv.handleSuspend()
    assert.equal(tv.wakeAfterSleep, false, 'no standby key, so no wake when the PC returns')

    const service2 = stubService({ power: 'on' })
    service2.controls.push({ id: 'power', role: 'power', type: 'sensor', writable: false })
    const tv2 = makeTV(service2)
    tv2.tracker.state = 'on'
    tv2.handleSuspend()
    assert.equal(tv2.wakeAfterSleep, true, 'a TV that is on still goes to standby with the PC')
})
