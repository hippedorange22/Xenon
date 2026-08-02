const koffi = require('koffi');

let user32, OpenInputDesktop, CloseDesktop;
try {
    user32 = koffi.load('user32.dll');
    OpenInputDesktop = user32.func('__stdcall', 'OpenInputDesktop', 'void*', ['uint32', 'bool', 'uint32']);
    CloseDesktop = user32.func('__stdcall', 'CloseDesktop', 'bool', ['void*']);
} catch (e) {
    console.error('Failed to load user32.dll for lock-monitor:', e);
}

const DESKTOP_READOBJECTS = 0x0100;

function isLocked() {
    if (!OpenInputDesktop) return false;
    let hDesk = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
    if (!hDesk) return true; 
    CloseDesktop(hDesk);
    return false;
}

const EventEmitter = require('events');
class LockMonitor extends EventEmitter {
    constructor() {
        super();
        this.timer = null;
        this.wasLocked = false;
    }

    start(intervalMs = 2000) {
        if (this.timer) return;
        this.wasLocked = isLocked();
        this.timer = setInterval(() => {
            const currentlyLocked = isLocked();
            if (currentlyLocked !== this.wasLocked) {
                this.wasLocked = currentlyLocked;
                this.emit(currentlyLocked ? 'lock' : 'unlock');
            }
        }, intervalMs);
        this.timer.unref(); // Don't block Node exit
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}

module.exports = new LockMonitor();
