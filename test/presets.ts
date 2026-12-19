import test from 'brittle'
import EventEmitter from 'bare-events'
import HyperswarmCarrier from '../lib/hyperswarm.ts'
import BleCarrier from '../lib/ble.ts'

test('Hyperswarm: anything, anywhere online, with receipts', (t) => {
  const carrier = new HyperswarmCarrier(new EventEmitter())

  t.is(carrier.name, 'swarm')
  t.is(carrier.state, 'on')
  t.is(carrier.caps.replicate, true)
  t.is(carrier.caps.files, Infinity)
  t.is(carrier.caps.receipts, 'delivered')
  t.is(carrier.caps.range, 'internet')
  t.is(carrier.caps.private, true)
  t.ok(carrier.caps.text >= 4096)
})

test('Hyperswarm: can be named, and limited to messages', (t) => {
  const carrier = new HyperswarmCarrier(new EventEmitter(), { name: 'p2p', modes: ['text'] })

  t.is(carrier.name, 'p2p')
  t.is(carrier.caps.replicate, false)
})

test('Bluetooth: in the room, messages and replication by default', (t) => {
  const carrier = new BleCarrier(new EventEmitter())

  t.is(carrier.name, 'ble')
  t.is(carrier.caps.range, 'room')
  t.is(carrier.caps.private, true)
  t.is(carrier.caps.replicate, true)
  t.ok(carrier.caps.text > 0)
})

test('Bluetooth: replicates up to maxReplicate, 1 MB by default', (t) => {
  t.is(new BleCarrier(new EventEmitter()).caps.files, 1024 * 1024)
  t.is(new BleCarrier(new EventEmitter(), { maxReplicate: 4096 }).caps.files, 4096)
})

test('Bluetooth: gatt is slower than l2cap', (t) => {
  const l2cap = new BleCarrier(new EventEmitter())
  const gatt = new BleCarrier(new EventEmitter(), { pipe: 'gatt' })

  t.ok(gatt.caps.throughput < l2cap.caps.throughput)
})

test('Bluetooth: short messages only, or replication only', (t) => {
  const text = new BleCarrier(new EventEmitter(), { modes: ['text'] })
  const replicate = new BleCarrier(new EventEmitter(), { modes: ['replicate'] })

  t.is(text.caps.replicate, false)
  t.is(replicate.caps.text, 0)
  t.is(replicate.caps.replicate, true)
})

test('Bluetooth: follows ble-swarm’s state', (t) => {
  const bt = Object.assign(new EventEmitter(), { state: 'unsupported' })

  t.is(new BleCarrier(bt).state, 'unsupported')
})
