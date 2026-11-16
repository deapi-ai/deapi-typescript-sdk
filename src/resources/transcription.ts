import type { HttpClient } from '../http.js';

// TODO(team): port from the Python SDK resources/transcription.py
export class Transcription {
  constructor(private readonly http: HttpClient) {}
}
