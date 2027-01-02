// Xenon Colors: lets Xenon follow the colours of the current effect.
// It is not a real device. It reads eight points of the canvas, left to right, and sends
// them to Xenon on this PC (127.0.0.1) a few times a second. Nothing else is sent, and
// nothing ever leaves the PC. Copy it to Documents\WhirlwindFX\Plugins and restart SignalRGB.
import udp from "@SignalRGB/udp";
export function Name() { return "Xenon Colors"; }
export function Version() { return "1.0.0"; }
export function Type() { return "network"; }
export function Publisher() { return "Xenon"; }
export function Size() { return [32, 20]; }
export function DefaultPosition() { return [0, 0]; }
export function DefaultScale() { return 10.0; } // the whole canvas, 320 x 200
export function SubdeviceController() { return false; }
export function ControllableParameters() { return []; }
/* global controller:readonly */

const ADDRESS = "127.0.0.1", PORT = 37220, ZONES = 8, ROWS = [4, 10, 16], EVERY = 66;
const zoneX = (i) => i * 4 + 2;
const names = [], positions = [];
for (let i = 0; i < ZONES; i++) { names.push("Zone " + (i + 1)); positions.push([zoneX(i), ROWS[1]]); }
export function LedNames() { return names; }
export function LedPositions() { return positions; }

let socket = null, last = 0;
function open() {
	socket = udp.createSocket();
	// Xenon may not be running. That is fine: what nobody reads is lost.
	socket.on("error", () => {});
}
export function Initialize() {
	device.setName("Xenon Colors");
	device.setFrameRateTarget(30);
	open();
}
// "XRGB", version 1, eight zones, then red, green and blue of each: 30 bytes.
function send(colors) {
	const now = Date.now();
	if (now - last < EVERY) { return; }
	last = now;
	try { socket.write([88, 82, 71, 66, 1, ZONES].concat(colors), ADDRESS, PORT); } catch (e) { open(); }
}
export function Render() {
	const out = [];
	for (let i = 0; i < ZONES; i++) {
		const sum = [0, 0, 0];
		for (const y of ROWS) { const c = device.color(zoneX(i), y); for (let k = 0; k < 3; k++) { sum[k] += c[k]; } }
		for (let k = 0; k < 3; k++) { out.push(Math.round(sum[k] / ROWS.length)); }
	}
	send(out);
}
export function Shutdown() { if (socket) { try { socket.close(); } catch (e) { /* closing anyway */ } } socket = null; }

export function DiscoveryService() {
	this.IconUrl = "";
	this.Initialize = function () {};
	this.Update = function () {
		for (const c of service.controllers) { c.obj.update(); }
		if (service.getController("xenon-colors") === undefined) { service.addController(new Colors()); }
	};
	this.Discovered = function () {};
}
class Colors {
	constructor() { this.id = "xenon-colors"; this.name = "Xenon Colors"; this.announced = false; }
	update() {
		if (this.announced) { return; }
		this.announced = true;
		service.updateController(this);
		service.announceController(this);
	}
}
