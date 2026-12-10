import "./sound-wheel/sound-wheel.ts"
import type { AudioEngine } from "./audio-engine.ts"

const wheel = document.querySelector<HTMLElement>("sound-wheel")!
let engine: AudioEngine | undefined
let generation = 0

// The wheel is a dumb interface: nothing audio-related is even loaded unless `audio` is set.
const sync = async () => {
	const id = ++generation
	if (wheel.hasAttribute("audio")) {
		if (engine) return
		const { AudioEngine } = await import("./audio-engine.ts")
		if (id === generation && !engine) engine = new AudioEngine(wheel)
	} else {
		engine?.destroy()
		engine = undefined
	}
}
new MutationObserver(() => void sync()).observe(wheel, {
	attributes: true,
	attributeFilter: ["audio"]
})
void sync()
wheel.focus()
