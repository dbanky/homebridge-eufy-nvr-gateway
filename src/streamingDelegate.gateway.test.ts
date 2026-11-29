import type { API, HAP, PlatformAccessory } from 'homebridge'

import type { CameraConfig, SessionInfo } from './settings.js'
import type { GatewayCamera } from './streamingDelegate.js'

import { Buffer } from 'node:buffer'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { streamAddress, StreamingDelegate } from './streamingDelegate.js'

const ffmpegRuns: string[] = []

vi.mock('@homebridge/camera-utils', () => ({ defaultFfmpegPath: '/usr/bin/ffmpeg' }))
vi.mock('./ffmpeg.js', () => ({
  FfmpegProcess: vi.fn().mockImplementation((_name: string, _id: string, _path: string, args: string) => {
    ffmpegRuns.push(args)
    return { stop: vi.fn(), stdin: { end: vi.fn() } }
  }),
}))
vi.mock('pick-port', () => ({ pickPort: vi.fn(async () => 51000) }))
vi.mock('node:dgram', () => ({
  createSocket: () => ({ on: vi.fn(), bind: vi.fn(), close: vi.fn() }),
}))
vi.mock('homebridge', () => ({
  APIEvent: { SHUTDOWN: 'shutdown' },
  AudioRecordingCodecType: { AAC_LC: 0 },
  AudioRecordingSamplerate: { KHZ_32: 32000 },
  AudioStreamingCodecType: { AAC_ELD: 2, OPUS: 3 },
  AudioStreamingSamplerate: { KHZ_16: 16000 },
  StreamRequestTypes: { START: 'start', RECONFIGURE: 'reconfigure', STOP: 'stop' },
}))

const hap = {
  CameraController: Object.assign(vi.fn().mockImplementation(() => ({ forceStopStreamingSession: vi.fn() })), { generateSynchronisationSource: () => 7 }),
  SRTPCryptoSuites: { AES_CM_128_HMAC_SHA1_80: 0 },
  H264Profile: { BASELINE: 0, MAIN: 1, HIGH: 2 },
  H264Level: { LEVEL3_1: 0, LEVEL3_2: 1, LEVEL4_0: 2 },
  VideoCodecType: { H264: 0 },
  EventTriggerOption: { MOTION: 0, DOORBELL: 1 },
} as unknown as HAP

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any
const api = { on: vi.fn() } as unknown as API

const sessionInfo: SessionInfo = {
  address: '192.168.1.50',
  ipv6: false,
  videoPort: 50000,
  videoReturnPort: 50001,
  videoCryptoSuite: 0 as any,
  videoSRTP: Buffer.alloc(30),
  videoSSRC: 1,
  audioPort: 50002,
  audioReturnPort: 50003,
  audioCryptoSuite: 0 as any,
  audioSRTP: Buffer.alloc(30),
  audioSSRC: 2,
}

function startRequest(sessionID: string) {
  return ({
    type: 'start',
    sessionID,
    video: { width: 1920, height: 1080, fps: 30, max_bit_rate: 2000, pt: 99, rtcp_interval: 1 },
    audio: { codec: 2, sample_rate: 16, max_bit_rate: 24, channel: 1, pt: 110 },
  }) as any
}

function gatewayCamera(): GatewayCamera & { client: any } {
  return {
    client: {
      wake: vi.fn(async () => 'WAKING'),
      sleep: vi.fn(async () => 'IDLE'),
      state: vi.fn(async () => 'IDLE'),
      snapshot: vi.fn(async () => Buffer.from('jpeg')),
    } as any,
    options: { camera: 'garden', wakeOnStream: true, sleepWhenStreamEnds: false, keepAliveMs: 10_000 },
  }
}

function config(): CameraConfig {
  return {
    name: 'Garden',
    gatewayCamera: 'garden',
    videoConfig: { source: '-rtsp_transport tcp -i rtsp://192.168.1.10:8554/garden', maxWidth: 1920, maxHeight: 1080 },
  }
}

describe('streamingDelegate with a gateway camera', () => {
  beforeEach(() => {
    ffmpegRuns.length = 0
  })

  it('wakes the camera when HomeKit starts a stream and lets go when it stops', async () => {
    const gateway = gatewayCamera()
    const delegate = new StreamingDelegate(log, config(), api, hap, {} as PlatformAccessory, undefined, gateway)
    delegate.pendingSessions.set('s1', sessionInfo)

    delegate.handleStreamRequest(startRequest('s1'), vi.fn())
    await vi.waitFor(() => expect(gateway.client.wake).toHaveBeenCalledWith('garden'))
    expect(delegate.wakeKeeper!.watching).toBe(1)
    expect(ffmpegRuns[0]).toContain('-rtsp_transport tcp -i rtsp://192.168.1.10:8554/garden')

    delegate.handleStreamRequest({ type: 'stop', sessionID: 's1' } as any, vi.fn())
    expect(delegate.wakeKeeper!.watching).toBe(0)
    delegate.wakeKeeper!.shutdown()
  })

  it('fits every frame into one fixed size, so the picture can change size when the camera wakes', () => {
    const delegate = new StreamingDelegate(log, config(), api, hap, {} as PlatformAccessory, undefined, gatewayCamera())
    delegate.pendingSessions.set('s1', sessionInfo)
    delegate.handleStreamRequest(startRequest('s1'), vi.fn())
    expect(ffmpegRuns[0]).toContain('-filter:v scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1')
    delegate.wakeKeeper!.shutdown()
  })

  it('keeps the plain resize for cameras without a gateway', () => {
    const plain = { ...config(), gatewayCamera: undefined }
    const delegate = new StreamingDelegate(log, plain, api, hap, {} as PlatformAccessory)
    delegate.pendingSessions.set('s1', sessionInfo)
    delegate.handleStreamRequest(startRequest('s1'), vi.fn())
    expect(ffmpegRuns[0]).toContain('force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2')
    expect(ffmpegRuns[0]).not.toContain('pad=')
  })

  it('takes snapshots from the gateway, which never wakes the camera', async () => {
    const gateway = gatewayCamera()
    const delegate = new StreamingDelegate(log, config(), api, hap, {} as PlatformAccessory, undefined, gateway)
    expect((await delegate.fetchSnapshot()).toString()).toBe('jpeg')
    expect(gateway.client.snapshot).toHaveBeenCalledWith('garden')
    expect(gateway.client.wake).not.toHaveBeenCalled()
  })

  it('uses a configured stillImageSource instead of the gateway snapshot', () => {
    const gateway = gatewayCamera()
    const withStill = config()
    withStill.videoConfig!.stillImageSource = '-i http://192.168.1.10:8099/api/cameras/garden/snapshot.jpg'
    const delegate = new StreamingDelegate(log, withStill, api, hap, {} as PlatformAccessory, '/nonexistent/ffmpeg', gateway)
    delegate.fetchSnapshot().catch(() => {})
    expect(gateway.client.snapshot).not.toHaveBeenCalled()
  })
})

describe('the stream\'s log line', () => {
  const started = () => log.info.mock.calls.map((c: unknown[]) => String(c[0])).filter((m: string) => m.startsWith('Starting video stream')).at(-1)

  it('with "copy", says what the gateway streams, from what it reported at startup', () => {
    const gateway = { ...gatewayCamera(), stream: { resolution: '2048x1536', codec: 'h264' } }
    const copy = { ...config(), videoConfig: { ...config().videoConfig, vcodec: 'copy', audio: true } }
    const delegate = new StreamingDelegate(log, copy, api, hap, {} as PlatformAccessory, undefined, gateway)
    delegate.pendingSessions.set('s1', sessionInfo)
    delegate.handleStreamRequest(startRequest('s1'), vi.fn())
    expect(started()).toBe('Starting video stream: 2048 x 1536 H.264 from the gateway, passed through (no conversion), sound AAC-ELD')
    expect(gateway.client.state).not.toHaveBeenCalled() // nothing is asked for the log
    delegate.wakeKeeper!.shutdown()
  })

  it('when converting, gives the size, frame rate and bitrate, and never "???"', () => {
    const delegate = new StreamingDelegate(log, config(), api, hap, {} as PlatformAccessory, undefined, gatewayCamera())
    delegate.pendingSessions.set('s1', sessionInfo)
    delegate.handleStreamRequest(startRequest('s1'), vi.fn())
    expect(started()).toBe('Starting video stream: 1920 x 1080, converted to H.264 (libx264), 30 fps, 2000 kbps')
    expect(started()).not.toMatch(/\?\?\?|native/)
    delegate.wakeKeeper!.shutdown()
  })
})

describe('the live view\'s address', () => {
  const prepare = (sourceAddress: string, addressVersion = 'ipv4') => ({
    sessionID: 's1',
    sourceAddress,
    targetAddress: '192.168.1.50',
    addressVersion,
    video: { port: 50000, srtpCryptoSuite: 0, srtp_key: Buffer.alloc(16), srtp_salt: Buffer.alloc(14) },
    audio: { port: 50002, srtpCryptoSuite: 0, srtp_key: Buffer.alloc(16), srtp_salt: Buffer.alloc(14) },
  }) as any

  it('is the address the Home app reached us at, announced to it and sent from', async () => {
    // A host with several addresses on the network (one per camera for an NVR): HAP alone would
    // announce the interface's first one, and FFmpeg send from whichever the routing table picks.
    const delegate = new StreamingDelegate(log, config(), api, hap, {} as PlatformAccessory, undefined, gatewayCamera())
    const callback = vi.fn()
    await delegate.prepareStream(prepare('::ffff:192.168.1.10'), callback)
    expect(callback.mock.calls[0][1].addressOverride).toBe('192.168.1.10')

    delegate.handleStreamRequest(startRequest('s1'), vi.fn())
    expect(ffmpegRuns.at(-1)).toContain('srtp://192.168.1.50:50000?rtcpport=50000&localaddr=192.168.1.10&pkt_size=1316')
    delegate.wakeKeeper!.shutdown()
  })

  it('is left to HAP when it can\'t be used', async () => {
    const delegate = new StreamingDelegate(log, config(), api, hap, {} as PlatformAccessory, undefined, gatewayCamera())
    const callback = vi.fn()
    await delegate.prepareStream(prepare(''), callback)
    expect(callback.mock.calls[0][1].addressOverride).toBeUndefined()
    delegate.handleStreamRequest(startRequest('s1'), vi.fn())
    expect(ffmpegRuns.at(-1)).not.toContain('localaddr')
    delegate.wakeKeeper!.shutdown()
  })

  it('takes only an address of the session\'s IP version, and no IPv6 link-local one', () => {
    expect(streamAddress('192.168.1.10', false)).toBe('192.168.1.10')
    // Homebridge's dual-stack listener: an IPv4 session's address comes IPv4-mapped.
    expect(streamAddress('::ffff:192.168.1.10', false)).toBe('192.168.1.10')
    expect(streamAddress('::FFFF:192.168.1.10', false)).toBe('192.168.1.10')
    expect(streamAddress('::192.168.1.10', false)).toBe('192.168.1.10')
    expect(streamAddress('fd00::10%eth0', true)).toBeUndefined()
    expect(streamAddress('fd00::10', true)).toBe('fd00::10')
    expect(streamAddress('192.168.1.10', true)).toBeUndefined()
    expect(streamAddress('fd00::10', false)).toBeUndefined()
    expect(streamAddress('fe80::1', true)).toBeUndefined()
    expect(streamAddress(undefined, false)).toBeUndefined()
  })
})
