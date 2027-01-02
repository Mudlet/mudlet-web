// On-device browser speech recognition behind Mudlet's stt.* API, whose contract
// is Mudlet's docs/stt-api.md. Bridge.lua holds the Lua half: argument checks,
// refusals and getInfo().
//
// The audio never leaves the player's computer. The Web Speech API on its own
// sends it to a server in Chrome, so only a browser with `processLocally` counts
// as having an engine. That is set on every session, and the browser then fails
// rather than fall back to its server. The microphone opens at stt.start(), and it
// is off in `uninitialized`, `ready` and `error`.

export type SttState = 'uninitialized' | 'ready' | 'starting' | 'listening' | 'processing' | 'error';

type EmitFn = (event: string, args: unknown[]) => void;

// The parts of the Web Speech API used here. TypeScript's DOM library does not
// have those for recognition on the device yet.
interface RecognitionItem { readonly isFinal: boolean; readonly 0: { readonly transcript: string } }
interface Recognition {
    lang: string;
    continuous: boolean;
    interimResults: boolean;
    processLocally: boolean;
    phrases: unknown[];
    onstart: (() => void) | null;
    onresult: ((e: { resultIndex: number; results: ArrayLike<RecognitionItem> }) => void) | null;
    onerror: ((e: { error: string; message: string }) => void) | null;
    onend: (() => void) | null;
    start(track: MediaStreamTrack): void;
    stop(): void;
    abort(): void;
}
interface RecognitionOptions { langs: string[]; processLocally: boolean }
interface RecognitionClass {
    new(): Recognition;
    readonly prototype: Recognition;
    available(options: RecognitionOptions): Promise<string>;
    install(options: RecognitionOptions): Promise<boolean>;
}
type PhraseClass = new(phrase: string, boost: number) => unknown;

/** How strongly the words of setVocabulary are favoured. Chrome repeats itself
 *  ("ignore the ignore the") with some 250 words at 3; at 1 they do no harm. */
const BOOST = 1;
/** Chrome often never finishes a phrase of one word. Those it does finish come
 *  half to three quarters of a second after the last partial one, and a word
 *  that comes later than that takes the place of the unfinished one. */
const SETTLE_MS = 1000;
/** How long a stop waits for the browser to finish the last phrase. Chrome does
 *  so within half a second or so, or not at all. */
const FINALISE_MS = 1000;
/** The longest it waits in all, when the browser goes on changing the phrase. */
const LONGEST_FINALISE_MS = 5000;
/** Louder than this is somebody speaking, or a noise. */
const SOUND = 0.03;
/** How long a sound may take to become a result: about three quarters of a second in Chrome. */
const RECOGNISE_MS = 1000;
/** A session shorter than this did not end from silence, and so many of them in
 *  a row will not get better by starting another. */
const SHORT_SESSION_MS = 1000;
const MOST_SHORT_SESSIONS = 3;
/** The longest a browser's timer waits; a longer one fires at once. */
const LONGEST_MS = 2 ** 31 - 1;

const REFUSED_WORDS = 'the browser did not take the vocabulary: ';
const NEEDS_INIT = 'speech recognition is in an error state - call stt.init() before listening again';

/** Whether two texts differ at most in capitals, spaces and punctuation, which
 *  Chrome adds as it finishes a phrase. */
const sameWords = (a: string, b: string) => bareWords(a) === bareWords(b);
const bareWords = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');

export class SttManager {
    private readonly Recognition?: RecognitionClass;
    private Phrase?: PhraseClass;
    private readonly language: string = typeof navigator === 'undefined' ? '' : navigator.language || 'en-US';
    private state: SttState = 'uninitialized';
    /** What the browser said of its model. Until it answers, that there is one. */
    private hasModel = true;
    private asked = false;
    /** Grows with each request, so that what an earlier one still awaits can tell it is over. */
    private request = 0;
    private recognition: Recognition | null = null;
    private startedAt = 0;
    private shortSessions = 0;
    /** Heard and not reported as a result yet. */
    private pending = '';
    /** The last phrase, if it was reported before the browser finished it. */
    private early = '';
    private settleTimer?: ReturnType<typeof setTimeout>;
    private finaliseTimer?: ReturnType<typeof setTimeout>;
    private finaliseBy = 0;
    private silenceTimer?: ReturnType<typeof setTimeout>;
    private silenceTimeout = 0;
    private phrases: unknown[] = [];
    private announcing = false;
    private stream: MediaStream | null = null;
    private audio: AudioContext | null = null;
    private analyser: AnalyserNode | null = null;

    constructor(private readonly emit: EmitFn) {
        if (typeof window === 'undefined' || typeof navigator === 'undefined' || !navigator.mediaDevices) return;
        const { SpeechRecognition, SpeechRecognitionPhrase } = window as unknown as {
            SpeechRecognition?: RecognitionClass; SpeechRecognitionPhrase?: PhraseClass;
        };
        if (!SpeechRecognition || !('processLocally' in SpeechRecognition.prototype)) return;
        this.Recognition = SpeechRecognition;
        if ('phrases' in SpeechRecognition.prototype) this.Phrase = SpeechRecognitionPhrase;
    }

    /** Whether this browser can recognise speech on the device. Browsers have the
     *  interface without a model too, and only tell when asked, so the first
     *  answer is that of the interface. */
    supported(): boolean {
        if (!this.Recognition) return false;
        if (!this.asked) {
            this.asked = true;
            this.Recognition.available(this.options()).then(
                answer => { this.hasModel = answer !== 'unavailable'; },
                // Not an answer, so the next call asks again.
                () => { this.hasModel = false; this.asked = false; },
            );
        }
        return this.hasModel;
    }

    /** Asks the browser again, and answers as the first time. */
    recheck(): boolean {
        this.hasModel = true;
        this.asked = false;
        return this.supported();
    }

    /** Whether the interface is there, without asking the browser about a model. */
    hasInterface(): boolean { return this.Recognition !== undefined; }
    /** What stt.getInfo().capabilities says of a built engine. */
    capabilities() {
        return { biasing: this.Phrase !== undefined, grammar: false, words: false, sensitivityTuning: false, onDevice: true };
    }
    getState(): SttState { return this.state; }
    getLanguage(): string { return this.language; }
    getSilenceTimeout(): number { return this.silenceTimeout; }

    /** The loudest of the last few samples, 0 to 1. */
    level(): number {
        return this.loudest(2048);
    }

    init(): void {
        if (this.state === 'uninitialized' || this.state === 'error') this.moveTo('ready');
    }

    /** Raises sysSTTError, except from inside a handler of it: a handler's own
     *  calls answer it through their return values alone, as Mudlet's do. It
     *  would run again otherwise, and make the same call again. */
    announce(message: string): void {
        if (this.announcing) return;
        this.announcing = true;
        try {
            this.emit('sysSTTError', [message]);
        } finally {
            this.announcing = false;
        }
    }

    // start, stop and cancel answer null, or why they refuse.

    start(): string | null {
        switch (this.state) {
            case 'starting':
            case 'listening': return null;
            case 'processing': return 'the last phrase is still being transcribed - try again in a moment';
            case 'error': return NEEDS_INIT;
            case 'uninitialized': return 'speech recognizer not initialized - call stt.init() first';
        }
        const request = ++this.request;
        this.shortSessions = 0;
        this.moveTo('starting');
        this.open(request).catch((error: unknown) => {
            if (request === this.request) this.fail(this.reasonOf(error));
        });
        return null;
    }

    stop(): string | null {
        if (this.state === 'error') {
            return 'nothing was stopped - speech recognition is in an error state; the sysSTTError event carries the reason';
        }
        if (this.state === 'starting') {
            this.end('ready');
        } else if (this.state === 'listening') {
            clearTimeout(this.silenceTimer);
            // The browser may still finish the phrase, so it is not reported as it is now.
            clearTimeout(this.settleTimer);
            this.finaliseBy = Date.now() + LONGEST_FINALISE_MS;
            this.waitForFinal();
            this.recognition?.stop();
            this.moveTo('processing');
        }
        return null;
    }

    private waitForFinal(): void {
        clearTimeout(this.finaliseTimer);
        this.finaliseTimer = setTimeout(() => {
            this.report();
            if (this.state === 'processing') this.end('ready');
        }, Math.min(FINALISE_MS, this.finaliseBy - Date.now()));
    }

    cancel(): string | null {
        if (this.state === 'error') {
            return 'nothing was cancelled - speech recognition is in an error state; the sysSTTError event carries the reason';
        }
        if (this.state !== 'uninitialized') this.end('ready');
        return null;
    }

    close(): void {
        const lost = this.state === 'processing' && this.pending !== '';
        this.end('uninitialized');
        if (lost) {
            this.announce('speech recognition was closed while the last phrase was still being transcribed, so that phrase is lost');
        }
    }

    /** The profile closes: everything off, and nobody left to tell. */
    destroy(): void {
        this.release();
        this.state = 'uninitialized';
    }

    setSilenceTimeout(msec: number): void {
        this.silenceTimeout = Math.min(Math.trunc(msec), LONGEST_MS);
        this.waitForSilence();
    }

    /** False when the browser cannot favour words, or would not take these. */
    setVocabulary(words: string[]): boolean {
        const { Phrase } = this;
        if (!Phrase) return false;
        try {
            const phrases = words.map(word => new Phrase(word, BOOST));
            if (this.recognition) this.recognition.phrases = phrases;
            this.phrases = phrases;
            return true;
        } catch (error) {
            this.announce(REFUSED_WORDS + this.reasonOf(error));
            return false;
        }
    }

    private options(): RecognitionOptions { return { langs: [this.language], processLocally: true }; }

    private async open(request: number): Promise<void> {
        const Recognition = this.Recognition!;
        const missing = `this browser has no speech model for ${this.language} on this computer`;
        let answer = await Recognition.available(this.options());
        if (answer === 'downloadable' || answer === 'downloading') {
            if (request !== this.request) return;
            // Nothing went wrong, but it can take minutes and no other event has words for it.
            this.announce(`the browser is downloading its speech model for ${this.language}, once; listening starts when it is done`);
            if (request !== this.request) return;
            if (!await Recognition.install(this.options())) throw new Error(missing);
            answer = await Recognition.available(this.options());
        }
        if (answer !== 'available') throw new Error(missing);
        if (request !== this.request) return;
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (request !== this.request) {
            stream.getTracks().forEach(track => track.stop());
            return;
        }
        this.stream = stream;
        const [track] = stream.getAudioTracks();
        track.onended = () => this.fail('the microphone was disconnected');
        this.audio = new window.AudioContext();
        this.analyser = this.audio.createAnalyser();
        // The most there is, two thirds of a second at 48 kHz: see waitForSilence().
        this.analyser.fftSize = 32768;
        this.audio.createMediaStreamSource(stream).connect(this.analyser);
        this.listen(track);
    }

    private listen(track: MediaStreamTrack): void {
        const recognition = new this.Recognition!();
        this.recognition = recognition;
        this.startedAt = Date.now();
        this.early = '';
        recognition.lang = this.language;
        recognition.processLocally = true;
        recognition.continuous = true;
        recognition.interimResults = true;
        // Each handler belongs to this session: release() takes them off.
        recognition.onstart = () => {
            if (this.state !== 'starting') return;
            this.moveTo('listening');
            this.waitForSilence();
        };
        recognition.onresult = e => {
            this.waitForSilence();
            // The unfinished rest of a phrase can come in pieces, and resultIndex is the
            // first one that changed, not the first one there is.
            let rest = '';
            for (let i = 0; i < e.results.length; i++) {
                if (!e.results[i].isFinal) rest += e.results[i][0].transcript;
                else if (i >= e.resultIndex) this.hear(e.results[i][0].transcript, true);
                if (this.recognition !== recognition) return;
            }
            this.hear(rest, false);
        };
        recognition.onerror = e => {
            // Silence is no fault, and the session that ends now is followed by another.
            if (e.error === 'no-speech' || e.error === 'aborted') return;
            // Any other words would be refused too, and each start with them.
            if (e.error === 'phrases-not-supported') {
                this.Phrase = undefined;
                this.phrases = [];
                this.emit('sysSTTCapabilitiesChanged', [JSON.stringify(this.capabilities())]);
                if (this.recognition !== recognition) return;
            }
            this.fail(this.reasonOf({ name: e.error, message: e.message }));
        };
        recognition.onend = () => {
            this.report();
            // A handler of the phrase may have ended it, or begun anew.
            if (this.recognition !== recognition) return;
            if (this.state === 'processing') { this.end('ready'); return; }
            // The browser ends a session by itself after a silence.
            this.shortSessions = Date.now() - this.startedAt < SHORT_SESSION_MS ? this.shortSessions + 1 : 0;
            if (this.shortSessions > MOST_SHORT_SESSIONS) this.fail('speech recognition keeps stopping in this browser');
            else this.listen(track);
        };
        try {
            if (this.phrases.length > 0) recognition.phrases = this.phrases;
        } catch (error) {
            this.phrases = [];
            this.fail(REFUSED_WORDS + this.reasonOf(error));
            return;
        }
        try {
            recognition.start(track);
        } catch (error) {
            this.fail(this.reasonOf(error));
        }
    }

    private hear(transcript: string, isFinal: boolean): void {
        const text = transcript.trim().replace(/[.,!?]+$/, '');
        clearTimeout(this.settleTimer);
        if (isFinal) {
            // The phrase that was reported can still be finished. Another one can come
            // finished at once, and the place in the list is the same for both.
            this.pending = this.early && sameWords(text, this.early) ? '' : text;
            this.early = '';
            this.report();
        } else if (text) {
            // What comes after an unfinished phrase takes its place, also the same word again.
            this.pending = text;
            this.early = '';
            // After a stop the browser still works on it, and the wait for that reports it.
            if (this.state === 'processing') {
                this.waitForFinal();
            } else {
                this.settleTimer = setTimeout(() => {
                    // Another session instead would take seconds and lose the next words.
                    this.early = this.pending;
                    this.report();
                }, SETTLE_MS);
            }
            this.emit('sysSTTPartialResult', [text]);
        } else {
            // The browser took back what it had heard.
            this.pending = '';
        }
    }

    private report(): void {
        clearTimeout(this.settleTimer);
        const phrase = this.pending;
        this.pending = '';
        if (phrase) this.emit('sysSTTResult', [phrase]);
    }

    private waitForSilence(): void {
        clearTimeout(this.silenceTimer);
        if (this.silenceTimeout <= 0 || this.state !== 'listening') return;
        this.silenceTimer = setTimeout(() => {
            // Words said in the last moments have no result yet. They get the time to
            // become one, and only once, so that a noise cannot keep the microphone open.
            if (this.loudest() < SOUND) this.stop();
            else this.silenceTimer = setTimeout(() => this.stop(), RECOGNISE_MS);
        }, this.silenceTimeout);
    }

    /** The loudest of the newest samples, 0 to 1; of all the analyser keeps without a count. */
    private loudest(count?: number): number {
        if (!this.analyser) return 0;
        const samples = new Float32Array(this.analyser.fftSize);
        this.analyser.getFloatTimeDomainData(samples);
        const newest = count === undefined ? samples : samples.subarray(-count);
        return Math.min(1, newest.reduce((most, one) => Math.max(most, Math.abs(one)), 0));
    }

    private fail(message: string): void {
        this.end('error');
        this.announce(message);
    }

    private end(state: SttState): void {
        this.release();
        this.moveTo(state);
    }

    private release(): void {
        this.request++;
        clearTimeout(this.settleTimer);
        clearTimeout(this.finaliseTimer);
        clearTimeout(this.silenceTimer);
        this.pending = '';
        const { recognition, stream, audio } = this;
        this.recognition = null;
        this.stream = null;
        this.audio = null;
        this.analyser = null;
        if (recognition) {
            recognition.onstart = recognition.onresult = recognition.onerror = recognition.onend = null;
            recognition.abort();
        }
        stream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
        void audio?.close();
    }

    private moveTo(state: SttState): void {
        if (state === this.state) return;
        this.state = state;
        this.emit('sysSTTStateChanged', [state]);
    }

    private reasonOf(error: unknown): string {
        const { name, message } = error as { name?: string; message?: string };
        switch (name) {
            case 'NotAllowedError':
            case 'not-allowed': return 'microphone permission denied - allow the microphone for this page in the browser, then call stt.init()';
            case 'NotFoundError': return 'there is no microphone';
            case 'NotReadableError':
            case 'audio-capture': return 'the microphone could not be read';
            case 'Error': return message || 'speech recognition failed';
            default: return [name, message].filter(Boolean).join(': ') || String(error);
        }
    }
}
