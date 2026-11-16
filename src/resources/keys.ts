import type { HttpClient } from '../http.js';

// TODO(team): port from the Python SDK resources/keys.py
export class KeysResource {
  constructor(private readonly http: HttpClient) {}
}
