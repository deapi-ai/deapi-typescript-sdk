import { describe, expect, it } from 'vitest';
import {
  parseTranscript,
  parseTranscriptSegment,
  parseTranscriptWord,
  transcriptOutputFormat,
} from '../src/transcript.js';
import { parseModelInfo } from '../src/types/common.js';

const CT2_JSON = {
  text: 'Hello there. Hi!',
  language: 'en',
  ts_level: 'word',
  diarization_available: true,
  segments: [
    {
      start: 0.0,
      end: 1.5,
      text: 'Hello there.',
      speaker: 'SPEAKER_00',
      words: [
        { word: 'Hello', start: 0.0, end: 0.6, score: 0.98, speaker: 'SPEAKER_00' },
        { word: 'there.', start: 0.7, end: 1.5, score: 0.91 },
      ],
    },
    { start: 1.6, end: 2.0, text: 'Hi!', speaker: 'SPEAKER_01', avg_logprob: -0.2 },
  ],
};

describe('parseTranscript', () => {
  it('parses a CT2 JSON document with words and speakers', () => {
    const t = parseTranscript(JSON.stringify(CT2_JSON), { outputFormat: 'json' });
    expect(t.format).toBe('json');
    expect(t.text).toBe('Hello there. Hi!');
    expect(t.language).toBe('en');
    expect(t.ts_level).toBe('word');
    expect(t.diarization_available).toBe(true);
    expect(t.segments).toHaveLength(2);
    expect(t.segments[0]!.speaker).toBe('SPEAKER_00');
    expect(t.segments[0]!.words![1]!.word).toBe('there.');
    expect(t.segments[0]!.words![0]!.score).toBe(0.98);
    expect(t.segments[0]!.words![1]!.speaker).toBeNull();
    expect(t.segments[1]!.words).toBeNull();
    expect(t.segments[1]!.avg_logprob).toBe(-0.2); // extra fields kept
    expect(JSON.parse(t.raw).language).toBe('en');
  });

  it('parses JSON without timestamps', () => {
    const t = parseTranscript('{"text": "just text", "language": "pl", "segments": []}');
    expect(t.format).toBe('json');
    expect(t.text).toBe('just text');
    expect(t.segments).toEqual([]);
    expect(t.ts_level).toBeNull();
  });

  it('accepts an already-decoded object', () => {
    const t = parseTranscript(CT2_JSON);
    expect(t.format).toBe('json');
    expect(t.segments).toHaveLength(2);
    expect(JSON.parse(t.raw)).toEqual(CT2_JSON);
  });

  it('returns plain Whisper text as format "text"', () => {
    const raw = '[0:00 - 0:05] Good morning.\n[0:05 - 0:09] Shall we start?';
    const t = parseTranscript(raw);
    expect(t.format).toBe('text');
    expect(t.text).toBe(raw);
    expect(t.raw).toBe(raw);
    expect(t.segments).toEqual([]);
    expect(t.language).toBeNull();
  });

  it('never decodes when outputFormat is "text"', () => {
    const raw = JSON.stringify(CT2_JSON);
    const t = parseTranscript(raw, { outputFormat: 'text' });
    expect(t.format).toBe('text');
    expect(t.text).toBe(raw);
  });

  it.each(['{"text": "cut off', '{not json}', '{"no_text": 1}', '["a"]', '', '{"text": 5}', '{"text": NaN}'])(
    'falls back to text for malformed input %j',
    (raw) => {
      const t = parseTranscript(raw, { outputFormat: 'json' });
      expect(t.format).toBe('text');
      expect(t.text).toBe(raw);
    },
  );

  it('treats null / undefined as empty text', () => {
    for (const raw of [null, undefined]) {
      const t = parseTranscript(raw);
      expect(t.format).toBe('text');
      expect(t.text).toBe('');
      expect(t.raw).toBe('');
    }
  });

  it('skips a bad segment', () => {
    const t = parseTranscript({ text: 'x', segments: ['oops', { text: 'ok', start: 1 }, { text: 5 }] });
    expect(t.segments.map((s) => s.text)).toEqual(['ok']);
  });

  it('accepts an empty transcript', () => {
    const t = parseTranscript('{"text": "", "segments": []}');
    expect(t.format).toBe('json');
    expect(t.text).toBe('');
    expect(t.segments).toEqual([]);
  });

  it('accepts leading whitespace before the JSON object', () => {
    expect(parseTranscript('  \n{"text": "x"}').format).toBe('json');
  });

  it('ignores non-string language / ts_level and non-boolean diarization', () => {
    const t = parseTranscript({ text: 'x', language: 5, ts_level: null, diarization_available: 'yes' });
    expect(t.language).toBeNull();
    expect(t.ts_level).toBeNull();
    expect(t.diarization_available).toBeNull();
  });

  it('keeps unknown top-level fields (an improvement over the Python SDK)', () => {
    const t = parseTranscript(JSON.stringify({ ...CT2_JSON, language_probability: 0.97, duration: 2.0 }));
    expect(t.language_probability).toBe(0.97);
    expect(t.duration).toBe(2);
    expect(t.format).toBe('json');
    expect(t.segments).toHaveLength(2);
    expect(parseTranscript({ text: 'x', language_probability: 0.5 }).language_probability).toBe(0.5);
  });

  it('never lets unknown fields override the parsed known fields', () => {
    const doc = {
      text: 'x',
      format: 'srt',
      raw: 'spoofed',
      language: 5,
      ts_level: ['word'],
      diarization_available: 'yes',
      segments: ['oops', { text: 'ok', start: '1.5' }],
    };
    const raw = JSON.stringify(doc);
    const t = parseTranscript(raw);
    expect(t.format).toBe('json');
    expect(t.raw).toBe(raw);
    expect(t.language).toBeNull();
    expect(t.ts_level).toBeNull();
    expect(t.diarization_available).toBeNull();
    expect(t.segments).toEqual([{ text: 'ok', start: 1.5, end: null, speaker: null, words: null }]);
  });

  it('has no extra fields for a plain-text result', () => {
    expect(Object.keys(parseTranscript('plain words')).sort()).toEqual(
      ['diarization_available', 'format', 'language', 'raw', 'segments', 'text', 'ts_level'],
    );
  });
});

describe('segment / word validation', () => {
  it('coerces numeric strings and booleans like pydantic lax mode', () => {
    expect(parseTranscriptSegment({ start: '1.5', end: ' 2 ' })).toMatchObject({ start: 1.5, end: 2, text: '' });
    expect(parseTranscriptSegment({ start: true }).start).toBe(1);
    expect(parseTranscriptWord({ score: '0.5' })).toEqual({
      word: '',
      start: null,
      end: null,
      speaker: null,
      score: 0.5,
    });
  });

  it.each([{ start: 'x' }, { text: 5 }, { text: null }, { speaker: 3 }, { words: 'x' }, { words: [{ word: null }] }])(
    'rejects malformed segment %j',
    (seg) => {
      expect(() => parseTranscriptSegment(seg)).toThrow(TypeError);
    },
  );

  it('fills defaults for an empty word', () => {
    expect(parseTranscriptSegment({ words: [{}] }).words).toEqual([
      { word: '', start: null, end: null, speaker: null, score: null },
    ]);
  });
});

describe('transcriptOutputFormat', () => {
  it('reads info.limits.output_format from a card', () => {
    expect(transcriptOutputFormat({ info: { limits: { output_format: 'json' } } })).toBe('json');
    expect(transcriptOutputFormat({ info: { limits: { output_format: null } } })).toBeNull();
    expect(transcriptOutputFormat({ slug: 'x' })).toBeNull();
    expect(transcriptOutputFormat(null)).toBeNull();
    expect(transcriptOutputFormat({ info: { limits: { output_format: '' } } })).toBeNull();
  });

  it('accepts a parsed ModelInfo', () => {
    const model = parseModelInfo({ slug: 'WhisperLargeV3Ct2', info: { limits: { output_format: 'json' } } });
    expect(transcriptOutputFormat(model)).toBe('json');
  });
});
