import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DownloadPayload } from '../shared/contracts';
import { parseRange } from '../shared/range.js';

function audioOutput({ options, advancedOptions }: DownloadPayload) {
  const range = parseRange(advancedOptions.timeRange);
  if (!range) throw new Error('Invalid time range');
  const codecs: Record<string, string> = {
    wav: `pcm_s${options.audioBitDepth || '16'}le`, flac: 'flac', mp3: 'libmp3lame', m4a: 'aac', aac: 'aac'
  };
  const output = ['-ar', options.audioSampleRate || '48000', '-acodec', codecs[options.audioFormat]];
  if (!['wav', 'flac'].includes(options.audioFormat)) output.push('-b:a', options.audioBitrate);
  if (range.start) output.push('-ss', String(range.start));
  if (Number.isFinite(range.end)) output.push('-t', String(range.end - range.start));
  return output;
}

export function audioArgs(payload: DownloadPayload) {
  return ['-x', '--audio-format', payload.options.audioFormat,
    '--postprocessor-args', 'ExtractAudio+ffmpeg_o:' + audioOutput(payload).join(' ')];
}

// ExtractAudio skips the encoder when the source already has the requested
// extension. Apply the same trim and encoding options once for those inputs.
export async function convertMatchingAudio(ffmpeg: string, file: string, payload: DownloadPayload, signal: AbortSignal) {
  const dir = await fs.mkdtemp(path.join(path.dirname(file), '.audio-'));
  const output = path.join(dir, 'output' + path.extname(file));
  try {
    await promisify(execFile)(ffmpeg, ['-v', 'error', '-i', file, '-map', '0:a:0', '-map', '0:v?',
      '-c:v', 'copy', ...audioOutput(payload), output], { windowsHide: true, signal });
    signal.throwIfAborted();
    await fs.rename(output, file);
  } finally {
    await fs.rm(output, { force: true });
    await fs.rmdir(dir);
  }
}

export async function verifyMedia(probe: string, file: string, payload: DownloadPayload) {
  const { options } = payload;
  const rawAac = options.type === 'audio' && options.audioFormat === 'aac';
  const { stdout } = await promisify(execFile)(probe, [
    '-v', 'error', '-select_streams', payload.options.type === 'audio' ? 'a:0' : 'V:0',
    ...(rawAac ? ['-count_packets'] : []),
    '-show_entries', 'stream=codec_name,sample_rate,nb_read_packets:format=duration,format_name', '-of', 'json', file
  ], { windowsHide: true, timeout: 15000 });
  const info = JSON.parse(stdout);
  const stream = info.streams?.[0];
  const tr = (ja: string, en: string) => payload.language === 'en' ? en : ja;
  if (!stream || !(Number(info.format?.duration) > 0)) {
    throw new Error(tr(`出力を再生できません: ${file}`, `Invalid media: ${file}`));
  }
  if (options.type === 'audio') {
    if (stream.sample_rate !== (options.audioSampleRate || '48000')) throw new Error(tr(`サンプルレートが指定と異なります: ${stream.sample_rate} Hz`, `Unexpected sample rate: ${stream.sample_rate} Hz`));
    if (options.audioFormat === 'wav' && stream.codec_name !== `pcm_s${options.audioBitDepth || '16'}le`) {
      throw new Error(tr(`WAV の形式が指定と異なります: ${stream.codec_name}`, `Unexpected WAV codec: ${stream.codec_name}`));
    }
    const range = parseRange(payload.advancedOptions.timeRange);
    // ADTS has no duration header. FFprobe estimates from bitrate, so count AAC-LC frames.
    const duration = rawAac && info.format.format_name === 'aac'
      ? Number(stream.nb_read_packets) * 1024 / Number(stream.sample_rate)
      : Number(info.format.duration);
    if (range && duration > range.end - range.start + 0.1) {
      throw new Error(tr(`指定区間より長い音声です: ${duration}秒`, `Unexpected duration: ${duration}s`));
    }
  }
  return (await fs.stat(file)).size;
}

// RIFF stores an ID3v2.3 tag in a word-aligned chunk. Keep the original
// intact until the copy, cover frame and updated RIFF size are all on disk.
export async function embedWavCover(file: string, image: string) {
  const jpeg = await fs.readFile(image);
  if (jpeg.readUInt16BE(0) !== 0xffd8) throw new Error('Expected JPEG thumbnail');
  const picture = Buffer.concat([Buffer.from('\0image/jpeg\0\x03\0'), jpeg]);
  const length = picture.length + 10;
  const header = Buffer.alloc(28);
  header.write('id3 ');
  header.writeUInt32LE(length + 10, 4);
  header.write('ID3\x03', 8);
  for (let i = 0; i < 4; i++) header[17 - i] = (length >>> (7 * i)) & 127;
  header.write('APIC', 18);
  header.writeUInt32BE(picture.length, 22);
  const chunk = Buffer.concat([header, picture, Buffer.alloc(length % 2)]);
  const dir = await fs.mkdtemp(path.join(path.dirname(file), '.wav-cover-'));
  const copy = path.join(dir, 'output.wav');
  try {
    await fs.copyFile(file, copy);
    const handle = await fs.open(copy, 'r+');
    try {
      const prefix = Buffer.alloc(12);
      await handle.read(prefix, 0, 12, 0);
      const size = (await handle.stat()).size;
      if (prefix.toString('ascii', 0, 4) !== 'RIFF' || prefix.toString('ascii', 8) !== 'WAVE' ||
          prefix.readUInt32LE(4) !== size - 8) throw new Error('Unsupported WAV header');
      prefix.writeUInt32LE(size + chunk.length - 8, 4);
      const headerWrite = await handle.write(prefix, 0, 12, 0);
      const chunkWrite = await handle.write(chunk, 0, chunk.length, size);
      if (headerWrite.bytesWritten !== 12 || chunkWrite.bytesWritten !== chunk.length) {
        throw new Error('Incomplete WAV cover write');
      }
    } finally {
      await handle.close();
    }
    await fs.rename(copy, file);
  } finally {
    await fs.rm(copy, { force: true });
    await fs.rmdir(dir);
  }
}
