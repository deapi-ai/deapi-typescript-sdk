import type { HttpClient } from '../http.js';

// TODO(team): port from the Python SDK resources/video.py
export class Video {
  constructor(private readonly http: HttpClient) {}
}
