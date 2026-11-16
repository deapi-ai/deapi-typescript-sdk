import type { HttpClient } from '../http.js';

// TODO(team): port from the Python SDK resources/audio.py
export class Audio {
  constructor(private readonly http: HttpClient) {}
}
