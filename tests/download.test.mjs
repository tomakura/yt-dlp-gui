import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parseRange, clipDuration } from '../dist-electron/shared/range.js';
import { estimateSize } from '../dist-electron/shared/estimate.js';
import { runDownload } from '../dist-electron/electron/download.js';
import { installBinaries } from '../dist-electron/electron/updates.js';
import { audioArgs, embedWavCover } from '../dist-electron/electron/media.js';

const range = { enabled: true, start: '00:45:31', end: '00:49:40' };
const options = { type: 'audio', audioFormat: 'wav', audioSampleRate: '48000', audioBitDepth: '16' };
const payload = { options, advancedOptions: { timeRange: range, cookiesBrowser: 'none' }, args: [], language: 'en' };

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-gui-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('range validation and open boundaries', () => {
  for (const [start, end] of [['', ''], ['00:60:00', ''], ['00:00:60', ''], ['1:00:00', ''],
    ['00:02:00', '00:01:00'], ['00:01:00', '00:01:00'], ['', '00:00:00']]) {
    assert.equal(parseRange({ enabled: true, start, end }), null);
  }
  assert.equal(clipDuration(3000, range), 249);
  assert.equal(clipDuration(2800, { ...range, end: '' }), 69);
  assert.equal(clipDuration(3000, { ...range, start: '' }), 2980);
  assert.equal(clipDuration(3000, { ...range, enabled: false }), 3000);
});

test('clip size and conversion use the same interval and sample rate', () => {
  assert.equal(estimateSize({ duration: 4222 }, options, range), 47808000);
  assert.equal(estimateSize({ duration: 4222, filesize: 422200 }, { type: 'video' }, range), 24900);
  const args = audioArgs({ ...payload, options: { ...options, audioSampleRate: '44100', audioBitDepth: '24' } });
  assert.match(args.at(-1), /-ar 44100 -acodec pcm_s24le -ss 2731 -t 249$/);
});

test('failed update and cancellation leave installed binary intact', async t => {
  const dir = await fixture(t);
  const target = path.join(dir, 'yt-dlp');
  await fs.writeFile(target, 'original');
  await assert.rejects(installBinaries([[path.join(dir, 'missing'), target]]));
  await assert.rejects(installBinaries([[process.execPath, target]], AbortSignal.abort()), /cancelled/);
  assert.equal(await fs.readFile(target, 'utf8'), 'original');
});

test('cover chunk preserves WAV data and updates the RIFF length', async t => {
  const dir = await fixture(t);
  const wav = path.join(dir, 'cover.wav');
  const jpg = path.join(dir, 'cover.jpg');
  const original = Buffer.from('RIFF\x08\0\0\0WAVEdata', 'binary');
  const jpeg = Buffer.from([255, 216, 1, 255, 217]);
  await fs.writeFile(wav, original);
  await fs.writeFile(jpg, jpeg);
  await embedWavCover(wav, jpg);
  const result = await fs.readFile(wav);
  assert.equal(result.readUInt32LE(4), result.length - 8);
  assert.equal(result.length % 2, 0);
  assert.deepEqual(result.subarray(8, 16), original.subarray(8));
  assert.equal(result.toString('ascii', 16, 20), 'id3 ');
  assert.ok(result.includes(Buffer.from('APIC')));
  assert.ok(result.includes(jpeg));
});

test('cover failure preserves original and unrelated files', async t => {
  const dir = await fixture(t);
  const wav = path.join(dir, 'song.wav');
  const jpg = path.join(dir, 'art.jpg');
  await fs.writeFile(wav, 'invalid header');
  await fs.writeFile(jpg, Buffer.from([255, 216, 255, 217]));
  await assert.rejects(embedWavCover(wav, jpg), /header/);
  assert.equal(await fs.readFile(wav, 'utf8'), 'invalid header');
  assert.deepEqual((await fs.readdir(dir)).sort(), ['art.jpg', 'song.wav']);
});

for (const [name, script, expected] of [
  ['already downloaded audio is never trimmed again', "console.log('[download] song.wav has already been downloaded'); console.log('[ExtractAudio] Not converting audio song.wav'); console.log('__YTDLP_GUI_PATH__:00002:song.wav')", /existing file/],
  ['partial playlist failure', "console.error('ERROR: second entry failed'); process.exitCode=1", /second entry failed/],
  ['TLS root cause', "console.error('certificate verify failed'); console.error('ERROR: ffmpeg exited with code 4294967291'); process.exitCode=1", /TLS/],
  ['reported failure with zero exit', "console.error('ERROR: conversion failed')", /conversion failed/],
  ['cancel after first output', "console.log('cancel-now')", /Cancelled/],
  ['no output despite zero exit', '', /No output/]
]) {
  test(name, async t => {
    const dir = await fixture(t);
    const file = path.join(dir, 'song.wav');
    const other = path.join(dir, 'song2.part');
    await fs.writeFile(file, 'completed');
    await fs.writeFile(other, 'unrelated');
    const job = { cancelled: false };
    const marker = script ? `console.log(${JSON.stringify('__YTDLP_GUI_PATH__:00001:' + file)});` : '';
    const runtime = {
      ytDlpInvocation: { command: process.execPath, argsPrefix: ['-e', marker + script, '--'] },
      ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', jsRuntimeArgs: [], env: { ...process.env }, temp: dir, userData: dir
    };
    await assert.rejects(runDownload({ ...payload, url: 'fixture', location: dir }, job, line => {
      if (line === 'cancel-now') job.cancelled = true;
    }, runtime), expected);
    assert.equal(await fs.readFile(file, 'utf8'), 'completed');
    assert.equal(await fs.readFile(other, 'utf8'), 'unrelated');
  });
}
