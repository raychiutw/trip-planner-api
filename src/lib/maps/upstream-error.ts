import { AppError } from '../../errors';

export class MapsUpstreamError extends AppError {
  constructor(readonly summary: string, detail: string = summary) {
    super('MAPS_UPSTREAM_FAILED', detail);
  }
}
