import type { HttpClient } from '../http.js';

// TODO(team): port from the Python SDK resources/ocr.py
export class OCR {
  constructor(private readonly http: HttpClient) {}
}
