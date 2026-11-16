import type { HttpClient } from '../http.js';

// TODO(team): port from the Python SDK resources/prompts.py
export class Prompts {
  constructor(private readonly http: HttpClient) {}
}
