/**
 * Optional Groq Whisper transcription (opt-in, off by default).
 * Records locally with MediaRecorder, sends the clip through the Rust backend
 * (which owns the API key), returns text.
 * Consent is the explicit mic press (or the Always Listen toggle) plus a
 * stored Groq key; the clip only leaves the machine when the operator asks it to.
 */
import { transcribeAudio } from './jarvisAi';

export interface RecordingHandle { stop: () => Promise<Blob>; cancel: () => void }

export async function recordClip(): Promise<RecordingHandle> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
  const recorder = new MediaRecorder(stream, { mimeType: mime });
  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
  recorder.start();

  const done = new Promise<Blob>((resolve) => {
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      resolve(new Blob(chunks, { type: mime }));
    };
  });

  return {
    stop: () => (recorder.state === 'inactive' ? done : (recorder.stop(), done)),
    cancel: () => { try { recorder.stop(); } catch { /* already stopped */ } stream.getTracks().forEach((t) => t.stop()); },
  };
}

/** FileReader → base64 (no data: prefix), for the Rust upload. */
const toBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? '').replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/**
 * Groq Whisper (whisper-large-v3-turbo) handles Pakistani English and other
 * South Asian English accents well — it is accent-agnostic by design.
 * language 'en' biases toward English without locking to a specific locale.
 */
export async function transcribeBlob(blob: Blob): Promise<string | null> {
  const audio = await toBase64(blob);
  if (!audio) return null;
  return transcribeAudio(audio, blob.type || 'audio/webm');
}

/** The shell calls this with the recorded clip. */
export const transcribeWithGroq = transcribeBlob;
