import type { HttpClient } from '../http.js';

// TODO(team): port from the Python SDK resources/account.py
export class AccountResource {
  constructor(private readonly http: HttpClient) {}
}
