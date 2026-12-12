import { sheetColumns, voiceAt } from './taste.js';

async function openai(path, payload, timeout, deadline) {
  const response = await fetch('https://api.openai.com/v1/' + path, {
    method: 'POST', signal: deadline ? AbortSignal.any([deadline,AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!response.ok) throw Error('Media service returned ' + response.status);
  return response;
}

export async function illustrate(film) {
  const shots = film.shots.map((shot, i) => (i + 1) + '. ' + shot[4]).join('\n');
  const columns = sheetColumns(film);
  const style = film.lead === 'block' ? 'Cinematic 3D voxel animation, expressive adult block characters' : 'Photoreal, detailed real environments and people';
  const response = await openai('images/generations', {
    model: 'gpt-image-2', size: columns === 4 ? '2048x1536' : '1536x1536', quality: 'medium', output_format: 'jpeg',
    prompt: `Create a ${columns*2} frame cinematic storyboard contact sheet. EXACTLY ${columns} columns across, 2 rows down. Equal PORTRAIT frames, full bleed, edge to edge absolutely NO gaps or borders. No words, no subtitles, no writing or numbers. Keep important action in the center of each frame. ${style}, vivid cinematic grade, richly lit. CONSISTENT cast, wardrobe and locations between frames. Original fictional adults only. No existing characters, celebrities, explicit content, nudity or injuries.
Art direction: ${film.style}
Left to right then next row, exactly ${columns*2} shots:
${shots}`
  }, 120000);
  return Buffer.from((await response.json()).data[0].b64_json, 'base64');
}

// The speech API emits signed 16-bit mono PCM at 24 kHz. Give each scene its
// own slot so short lines leave silence rather than advancing the next line.
export function mixLines(lines, shotMs) {
  const samples = 24 * shotMs;
  const size = lines.length * samples * 2;
  const wav = Buffer.alloc(44 + size);
  wav.write('RIFF');
  wav.writeUInt32LE(size + 36,4);
  wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16);
  wav.writeUInt16LE(1,20);
  wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(24000,24);
  wav.writeUInt32LE(48000,28);
  wav.writeUInt16LE(2,32);
  wav.writeUInt16LE(16,34);
  wav.write('data',36);
  wav.writeUInt32LE(size,40);
  lines.forEach((line,index) => {
    const start = 44 + index*samples*2;
    if (line.length <= samples*2) return line.copy(wav,start);
    const step = line.length / (samples*2);
    for (let i=0; i<samples; i++) {
      wav.writeInt16LE(line.readInt16LE(2*Math.floor(i*step)), start+i*2);
    }
  });
  return wav;
}

export async function speak(film) {
  const lines = [];
  const session = new AbortController();
  const deadline = AbortSignal.any([session.signal,AbortSignal.timeout(105000)]);
  let next = 0;
  async function record() {
    while (next < film.shots.length) {
      const i = next++;
      const response = await openai('audio/speech', {
        model: 'gpt-4o-mini-tts', voice: voiceAt(film,i), response_format: 'pcm',
        input: film.shots[i][0],
        instructions: film.replyVoice
          ? 'One urgent reply in a dramatic confrontation. Address the other person directly. Under 2.8 seconds, no extra words.'
          : 'Perform this single line as a ' + film.format + ' narrator. Expressive conversational voice. Take about 3 seconds. No additional words.'
      }, 30000, deadline);
      lines[i] = Buffer.from(await response.arrayBuffer());
    }
  }
  try {
    await Promise.all([record(),record()]);
  } finally {
    session.abort();
  }
  return mixLines(lines,film.shotMs);
}
