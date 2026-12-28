import { sheetColumns, voiceAt } from './taste.js';

// The largest image or narration worth keeping, well under what one LoopDO row can hold.
const MAX_BYTES = 1_900_000;

async function openai(path, payload, timeout, deadline) {
  const response = await fetch('https://api.openai.com/v1/' + path, {
    method: 'POST', signal: deadline ? AbortSignal.any([deadline,AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY?.trim(), 'Content-Type': 'application/json' },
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
    model: 'gpt-image-2', size: columns === 4 ? '2048x1536' : '1536x1536', quality: 'medium', output_format: 'jpeg', output_compression: 75,
    prompt: `Create a ${columns*2} frame cinematic storyboard contact sheet. EXACTLY ${columns} columns across, 2 rows down. Equal PORTRAIT frames, full bleed, edge to edge absolutely NO gaps or borders. No words, no subtitles, no writing or numbers. Keep important action in the center of each frame. ${style}, vivid cinematic grade, richly lit. CONSISTENT cast, wardrobe and locations between frames. Original fictional adults only. No existing characters, celebrities, explicit content, nudity or injuries.
Art direction: ${film.style}
Left to right then next row, exactly ${columns*2} shots:
${shots}`
  }, 120000);
  const image = Buffer.from((await response.json()).data[0].b64_json,'base64');
  if (image.byteLength > MAX_BYTES) throw Error('Image too large');
  return image.buffer.slice(image.byteOffset,image.byteOffset + image.byteLength);
}

// Each line stays the MP3 that OpenAI returned. They are stored back to back, and the player uses these lengths to
// cut them apart and start each one with its shot, so the Worker never touches a sample.
export async function speak(film) {
  const lines = [];
  const session = new AbortController();
  const deadline = AbortSignal.any([session.signal,AbortSignal.timeout(105000)]);
  let next = 0;
  async function record() {
    while (next < film.shots.length) {
      const i = next++;
      const response = await openai('audio/speech', {
        model: 'gpt-4o-mini-tts', voice: voiceAt(film,i), response_format: 'mp3',
        input: film.shots[i][0],
        instructions: film.replyVoice
          ? 'One urgent reply in a dramatic confrontation. Address the other person directly. Under 2.8 seconds, no extra words.'
          : 'Perform this single line as a ' + film.format + ' narrator. Expressive conversational voice. Take about 3 seconds. No additional words.'
      }, 30000, deadline);
      lines[i] = await response.arrayBuffer();
    }
  }
  try {
    await Promise.all([record(),record()]);
  } finally {
    session.abort();
  }
  const lengths = lines.map(line => line.byteLength);
  const bytes = new Uint8Array(lengths.reduce((sum,length) => sum + length, 0));
  if (bytes.byteLength > MAX_BYTES) throw Error('Narration too large');
  let end = 0;
  for (const line of lines) {
    bytes.set(new Uint8Array(line),end);
    end += line.byteLength;
  }
  return { bytes: bytes.buffer, lengths };
}
