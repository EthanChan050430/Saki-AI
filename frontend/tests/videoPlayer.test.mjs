import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractVideoObservationUrl,
  formatVideoResolution,
  formatVideoTime,
  nextPlaybackRate,
  resolveInlineVideoUrl,
} from '../src/utils/videoPlayer.js';

test('formatVideoTime formats seconds, minutes, and hours cleanly', () => {
  assert.equal(formatVideoTime(0), '0:00');
  assert.equal(formatVideoTime(5.7), '0:05');
  assert.equal(formatVideoTime(65), '1:05');
  assert.equal(formatVideoTime(3661), '1:01:01');
  assert.equal(formatVideoTime(-3), '0:00');
});

test('resolveInlineVideoUrl appends inline=1 without duplicating it', () => {
  assert.equal(
    resolveInlineVideoUrl('/api/files/download?path=foo.mp4', 'http://localhost:5480'),
    'http://localhost:5480/api/files/download?path=foo.mp4&inline=1'
  );
  assert.equal(
    resolveInlineVideoUrl('/api/files/download?path=foo.mp4&inline=1', 'http://localhost:5480'),
    'http://localhost:5480/api/files/download?path=foo.mp4&inline=1'
  );
  assert.equal(
    resolveInlineVideoUrl('https://cdn.example.com/clip.mp4', 'http://localhost:5480'),
    'https://cdn.example.com/clip.mp4?inline=1'
  );
  assert.equal(resolveInlineVideoUrl('blob:https://app.test/123'), 'blob:https://app.test/123');
});

test('extractVideoObservationUrl extracts local or remote video URLs and ignores errors', () => {
  assert.equal(
    extractVideoObservationUrl('Video generated (dreamina-seedance-2-5): /api/files/download?path=C%3A%5Cout.mp4'),
    '/api/files/download?path=C%3A%5Cout.mp4'
  );
  assert.equal(
    extractVideoObservationUrl('Video generated: https://cdn.test/demo.mp4?token=abc'),
    'https://cdn.test/demo.mp4?token=abc'
  );
  assert.equal(extractVideoObservationUrl('Error calling Custom Video API: timeout'), '');
});

test('nextPlaybackRate cycles playback speeds and formatVideoResolution labels standard tiers', () => {
  assert.equal(nextPlaybackRate(1), 1.25);
  assert.equal(nextPlaybackRate(2), 0.5);
  assert.equal(formatVideoResolution(1920, 1080), '1080p');
  assert.equal(formatVideoResolution(720, 1280), '720p');
  assert.equal(formatVideoResolution(3840, 2160), '4K');
  assert.equal(formatVideoResolution(320, 240), '320×240');
});
