import { CONTROL_CHANGE, NOTE_OFF, NOTE_ON, PITCH_BEND } from "./lib/commands.ts"
import { EVENT_RECORDER_TOGGLE } from "./lib/events.ts"
import type { InstrumentEventMap } from "./lib/instrument.ts"

const VOLUME_CONTROLLER = 7
const TIMBRE_CONTROLLER = 74
const WAVES: OscillatorType[] = ["sine", "triangle", "sawtooth", "square"]
const ATTACK = 0.012
const RELEASE = 0.18
const MAX_VOICES = 32

interface Channel {
	input: GainNode
	/** Pitch bend in semitones. */
	bend: number
	timbre: number
}

interface Voice {
	channel: Channel
	oscillators: OscillatorNode[]
	filter: BiquadFilterNode
	envelope: GainNode
	frequency: number
	release(): void
}

/**
 * A small polyphonic synth that plays the Sound Wheel's noteOn, noteOff, pitchBend and
 * controlChange events. Each MIDI channel has its own bend, volume and timbre, so the
 * wheel's per-node pitch bend lands on the exact frequency of the colour.
 */
export class AudioEngine {
	context?: AudioContext
	private master?: GainNode
	private wet?: GainNode
	private tap?: MediaStreamAudioDestinationNode
	private channels = new Map<string, Channel>()
	private voices = new Map<string, Voice>()
	private recorder?: MediaRecorder
	private chunks: Blob[] = []
	private abort = new AbortController()

	constructor(private readonly target: HTMLElement) {
		const options = { signal: this.abort.signal }
		const listen = <K extends keyof InstrumentEventMap>(
			type: K,
			handler: (detail: InstrumentEventMap[K]["detail"]) => void
		) => target.addEventListener(type, (event) => handler((event as CustomEvent).detail), options)
		listen(NOTE_ON, (detail) => this.noteOn(detail.group, detail.channel, detail.id, detail.note.frequency))
		listen(NOTE_OFF, (detail) => this.noteOff(detail.group, detail.channel, detail.id))
		listen(PITCH_BEND, (detail) => this.bend(detail.group, detail.channel, detail.value))
		listen(CONTROL_CHANGE, (detail) =>
			this.control(detail.group, detail.channel, detail.controller, detail.value)
		)
		target.addEventListener(
			EVENT_RECORDER_TOGGLE,
			(event) => {
				event.preventDefault()
				void this.toggleRecording()
			},
			options
		)
	}

	/** Optional colour: low-pass filter, sub-oscillator and reverb. Off by default for clarity. */
	private get enhanced() {
		return this.target.hasAttribute("enhanced")
	}

	private get bendRange() {
		const value = Number(this.target.getAttribute("bend-range") ?? 2)
		return Number.isFinite(value) && value > 0 ? value : 2
	}

	private ensure() {
		if (!this.context) {
			const context = new AudioContext({ latencyHint: "interactive" })
			const master = context.createGain()
			master.gain.value = 0.7
			// Gentle limiting so stacked nodes never clip.
			const limiter = context.createDynamicsCompressor()
			limiter.threshold.value = -10
			limiter.knee.value = 12
			limiter.ratio.value = 6
			limiter.attack.value = 0.004
			limiter.release.value = 0.2
			const dry = context.createGain()
			const wet = context.createGain()
			wet.gain.value = 0
			const reverb = context.createConvolver()
			reverb.buffer = impulse(context, 1.8, 3)
			master.connect(dry).connect(limiter)
			master.connect(reverb).connect(wet).connect(limiter)
			limiter.connect(context.destination)
			this.tap = context.createMediaStreamDestination()
			limiter.connect(this.tap)
			this.context = context
			this.wet = wet
			this.master = master
		}
		if (this.context.state !== "running") {
			void this.context.resume()
		}
		return this.context
	}

	private channel(group: number, channel: number) {
		const key = `${group}:${channel}`
		let state = this.channels.get(key)
		if (!state) {
			const context = this.ensure()
			const input = context.createGain()
			input.connect(this.master!)
			state = { input, bend: 0, timbre: 0 }
			this.channels.set(key, state)
		}
		return state
	}

	private noteOn(group: number, channelNumber: number, id: number, frequency: number) {
		const context = this.ensure()
		const channel = this.channel(group, channelNumber)
		const key = `${group}:${channelNumber}:${id}`
		this.voices.get(key)?.release()
		if (this.voices.size >= MAX_VOICES) {
			this.voices.values().next().value?.release()
		}
		const now = context.currentTime
		const enhanced = this.enhanced
		this.wet!.gain.setTargetAtTime(enhanced ? 0.22 : 0, now, 0.05)
		const envelope = context.createGain()
		envelope.gain.setValueAtTime(0, now)
		envelope.gain.linearRampToValueAtTime(0.35, now + ATTACK)
		const filter = context.createBiquadFilter()
		filter.type = enhanced ? "lowpass" : "allpass"
		filter.Q.value = 0.7
		filter.frequency.value = Math.min(frequency * 8, 12000)
		filter.connect(envelope).connect(channel.input)
		const main = context.createOscillator()
		main.type = WAVES[channel.timbre]!
		main.frequency.value = frequency
		main.detune.value = channel.bend * 100
		main.connect(filter)
		main.start(now)
		const oscillators = [main]
		const extras: AudioNode[] = []
		if (enhanced) {
			// A quiet sub an octave down for bass weight.
			const sub = context.createOscillator()
			sub.type = "sine"
			sub.frequency.value = frequency / 2
			sub.detune.value = channel.bend * 100
			const subLevel = context.createGain()
			subLevel.gain.value = 0.4
			sub.connect(subLevel).connect(filter)
			sub.start(now)
			oscillators.push(sub)
			extras.push(sub, subLevel)
		}
		const voice: Voice = {
			channel,
			oscillators,
			filter,
			envelope,
			frequency,
			release: () => {
				if (this.voices.get(key) === voice) {
					this.voices.delete(key)
				}
				const at = context.currentTime
				envelope.gain.cancelScheduledValues(at)
				envelope.gain.setValueAtTime(envelope.gain.value, at)
				envelope.gain.setTargetAtTime(0, at, RELEASE / 4)
				for (const oscillator of voice.oscillators) {
					oscillator.stop(at + RELEASE * 2)
				}
				main.onended = () => {
					for (const node of [main, ...extras, filter, envelope]) {
						node.disconnect()
					}
				}
			}
		}
		this.voices.set(key, voice)
	}

	private noteOff(group: number, channel: number, id: number) {
		this.voices.get(`${group}:${channel}:${id}`)?.release()
	}

	private bend(group: number, channelNumber: number, value: number) {
		const channel = this.channel(group, channelNumber)
		channel.bend = value * this.bendRange
		const now = this.context!.currentTime
		for (const [key, voice] of this.voices) {
			if (voice.channel === channel) {
				for (const oscillator of voice.oscillators) {
					oscillator.detune.setTargetAtTime(channel.bend * 100, now, 0.005)
				}
			}
			void key
		}
	}

	private control(group: number, channelNumber: number, controller: number, value: number) {
		const channel = this.channel(group, channelNumber)
		const now = this.context!.currentTime
		if (controller === VOLUME_CONTROLLER) {
			channel.input.gain.setTargetAtTime(value * value, now, 0.015)
		} else if (controller === TIMBRE_CONTROLLER) {
			channel.timbre = Math.max(0, Math.min(WAVES.length - 1, Math.round(value * 3)))
			for (const voice of this.voices.values()) {
				if (voice.channel === channel) {
					voice.oscillators[0]!.type = WAVES[channel.timbre]!
				}
			}
		}
	}

	private async toggleRecording() {
		if (this.recorder?.state === "recording") {
			this.recorder.stop()
			return
		}
		this.ensure()
		const type = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find((mime) =>
			MediaRecorder.isTypeSupported(mime)
		)
		const recorder = new MediaRecorder(this.tap!.stream, type ? { mimeType: type } : undefined)
		this.chunks = []
		recorder.ondataavailable = (event) => event.data.size && this.chunks.push(event.data)
		recorder.onstop = () => {
			document.body.classList.remove("is-recording")
			const blob = new Blob(this.chunks, { type: recorder.mimeType })
			const extension = recorder.mimeType.includes("ogg")
				? "ogg"
				: recorder.mimeType.includes("mp4")
					? "m4a"
					: "webm"
			const link = document.createElement("a")
			link.href = URL.createObjectURL(blob)
			link.download = `sound-wheel-${new Date().toISOString().replace(/[:.]/g, "-")}.${extension}`
			link.click()
			setTimeout(() => URL.revokeObjectURL(link.href), 10_000)
		}
		recorder.start()
		this.recorder = recorder
		document.body.classList.add("is-recording")
	}

	destroy() {
		this.abort.abort()
		for (const voice of [...this.voices.values()]) {
			voice.release()
		}
		if (this.recorder?.state === "recording") {
			this.recorder.stop()
		}
		void this.context?.close()
		this.context = undefined
	}
}

/** Decaying noise, a cheap room reverb. */
function impulse(context: BaseAudioContext, seconds: number, decay: number) {
	const length = Math.floor(context.sampleRate * seconds)
	const buffer = context.createBuffer(2, length, context.sampleRate)
	for (let channel = 0; channel < 2; ++channel) {
		const data = buffer.getChannelData(channel)
		for (let i = 0; i < length; ++i) {
			data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** decay
		}
	}
	return buffer
}
