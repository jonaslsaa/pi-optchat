export interface ChildReport { id: string; text: string }

/** Each child has one slot in spawn order. A pause fills it with a note; the child reports independently afterwards. */
export class ReportBatch {
  /** The journal must be cleared under the same key it was written with, regardless of membership. */
  readonly key: string;
  private readonly slots = new Map<string, ChildReport | undefined>();

  constructor(ids: readonly string[]) {
    this.key = ids[0];
    for (const id of ids) this.slots.set(id, undefined);
  }

  collect(report: ChildReport) {
    this.slots.set(report.id, report);
    const reports = [...this.slots.values()].filter(slot => slot !== undefined);
    return { reports, ready: reports.length === this.slots.size };
  }
}
