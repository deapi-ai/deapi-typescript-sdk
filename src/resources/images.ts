import type { HttpClient } from '../http.js';

// TODO(team): port from the Python SDK resources/images.py
export class Images {
  constructor(private readonly http: HttpClient) {}
}
