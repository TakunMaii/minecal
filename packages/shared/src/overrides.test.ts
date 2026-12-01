/**
 * Occurrence-override composition tests.
 *
 * These exist because of a real data-loss bug. An occurrence override is merged
 * as a whole object, so writing `{ movedTo }` over one that already held
 * `{ completed: true }` silently erased the tick. In the app that meant dragging
 * a repeating task you had already ticked would un-tick it — a small, plausible
 * user action quietly losing their input.
 *
 * The fix is that `OpBuilder` composes the new state onto whatever is already
 * recorded, and the UI passes that existing value in. These tests pin the
 * behaviour so it cannot regress.
 */

import { describe, expect, it } from 'vitest';

import { Hlc, OpBuilder, Replica, resolveSeries } from './index.ts';
import type { Op } from './types.ts';

function device(id = 'dev-1', wall = 1_000_000) {
  return new OpBuilder(id, new Hlc(wall * 1024));
}

/** Create a weekly recurring task and return its id. */
function withSeries(b: OpBuilder, replica: Replica, date = '2026-11-30'): string {
  const create = b.createTask({
    title: 'Weekly',
    date,
    recurrence: { freq: 'weekly', interval: 1, byWeekday: [1], until: null },
  });
  replica.apply(create);
  return create.entityId;
}

/** The override currently recorded for one occurrence. */
function overrideOf(replica: Replica, taskId: string, date: string) {
  return replica.tasks.get(taskId)?.overrides[date];
}

describe('occurrence override composition', () => {
  it('keeps a tick when the occurrence is then dragged', () => {
    const b = device();
    const replica = new Replica();
    const id = withSeries(b, replica);

    replica.apply(b.completeOccurrence(id, '2026-11-30', true));
    expect(overrideOf(replica, id, '2026-11-30')).toEqual({ completed: true });

    // The UI reads the current override and passes it back in.
    const existing = overrideOf(replica, id, '2026-11-30');
    replica.apply(b.moveOccurrence(id, '2026-11-30', '2026-12-02', existing));

    // Both fields must survive: the task is ticked *and* moved.
    expect(overrideOf(replica, id, '2026-11-30')).toEqual({
      completed: true,
      movedTo: '2026-12-02',
    });
  });

  it('keeps a moved day when the occurrence is then ticked', () => {
    const b = device();
    const replica = new Replica();
    const id = withSeries(b, replica);

    replica.apply(b.moveOccurrence(id, '2026-11-30', '2026-12-02'));
    const existing = overrideOf(replica, id, '2026-11-30');
    replica.apply(b.completeOccurrence(id, '2026-11-30', true, existing));

    expect(overrideOf(replica, id, '2026-11-30')).toEqual({
      completed: true,
      movedTo: '2026-12-02',
    });
  });

  it('still resolves the occurrence as ticked and moved', () => {
    const b = device();
    const replica = new Replica();
    const id = withSeries(b, replica);

    replica.apply(b.completeOccurrence(id, '2026-11-30', true));
    replica.apply(
      b.moveOccurrence(id, '2026-11-30', '2026-12-02', overrideOf(replica, id, '2026-11-30')),
    );

    const task = replica.tasks.get(id)!;
    const resolved = resolveSeries(
      task.fields.recurrence!,
      '2026-11-30',
      task.fields.completed,
      task.overrides,
      '2026-11-29',
      '2026-12-06',
    );

    const occ = resolved.find((r) => r.occurrenceDate === '2026-11-30')!;
    expect(occ.completed).toBe(true);
    expect(occ.displayDate).toBe('2026-12-02');
    expect(occ.moved).toBe(true);
  });

  it('can un-tick a moved occurrence without losing the move', () => {
    const b = device();
    const replica = new Replica();
    const id = withSeries(b, replica);

    replica.apply(b.moveOccurrence(id, '2026-11-30', '2026-12-02'));
    replica.apply(
      b.completeOccurrence(id, '2026-11-30', true, overrideOf(replica, id, '2026-11-30')),
    );
    replica.apply(
      b.completeOccurrence(id, '2026-11-30', false, overrideOf(replica, id, '2026-11-30')),
    );

    expect(overrideOf(replica, id, '2026-11-30')).toEqual({
      completed: false,
      movedTo: '2026-12-02',
    });
  });

  it('composes correctly when no prior override exists', () => {
    // The common case: the first edit to an occurrence. Nothing to carry
    // forward, so the result must be exactly the change.
    const b = device();
    const replica = new Replica();
    const id = withSeries(b, replica);

    replica.apply(b.moveOccurrence(id, '2026-11-30', '2026-12-03', undefined));
    expect(overrideOf(replica, id, '2026-11-30')).toEqual({ movedTo: '2026-12-03' });
  });

  it('never writes an undefined field over an existing one', () => {
    // `setOccurrence` takes a partial change. An explicitly undefined entry must
    // be ignored rather than serialised, or it would erase the field.
    const b = device();
    const replica = new Replica();
    const id = withSeries(b, replica);

    replica.apply(b.completeOccurrence(id, '2026-11-30', true));
    replica.apply(
      b.setOccurrence(
        id,
        '2026-11-30',
        { movedTo: '2026-12-04', completed: undefined },
        overrideOf(replica, id, '2026-11-30'),
      ),
    );

    const ov = overrideOf(replica, id, '2026-11-30')!;
    expect(ov.movedTo).toBe('2026-12-04');
    expect(ov.completed).toBe(true);
    // And nothing undefined leaked into the serialised payload.
    expect(Object.values(ov).every((v) => v !== undefined)).toBe(true);
  });

  it('survives a round trip through JSON, as the wire format requires', () => {
    const b = device();
    const replica = new Replica();
    const id = withSeries(b, replica);

    replica.apply(b.completeOccurrence(id, '2026-11-30', true));
    replica.apply(
      b.moveOccurrence(id, '2026-11-30', '2026-12-02', overrideOf(replica, id, '2026-11-30')),
    );

    // Everything that crosses the network is JSON, so the composed object must
    // be JSON-clean — no undefined values that would vanish silently.
    const ops: Op[] = replica.log.filter((o) => o.entity === 'override');
    for (const op of ops) {
      const encoded = JSON.stringify(op);
      const decoded = JSON.parse(encoded) as Op;
      replica.apply(decoded); // must be a no-op, not a re-write
    }
    replica.applyAll(ops.map((o) => JSON.parse(JSON.stringify(o)) as Op));

    expect(overrideOf(replica, id, '2026-11-30')).toEqual({
      completed: true,
      movedTo: '2026-12-02',
    });
  });

  it('keeps the skipped flag when combining with a tick', () => {
    const b = device();
    const replica = new Replica();
    const id = withSeries(b, replica);

    replica.apply(b.skipOccurrence(id, '2026-11-30'));
    const existing = overrideOf(replica, id, '2026-11-30');
    replica.apply(b.completeOccurrence(id, '2026-11-30', true, existing));

    // A skipped occurrence is removed from the series regardless of its tick
    // state, but the recorded override must not lose either field.
    const ov = overrideOf(replica, id, '2026-11-30')!;
    expect(ov.skipped).toBe(true);
    expect(ov.completed).toBe(true);

    const task = replica.tasks.get(id)!;
    const resolved = resolveSeries(
      task.fields.recurrence!,
      '2026-11-30',
      task.fields.completed,
      task.overrides,
      '2026-11-29',
      '2026-12-06',
    );
    expect(resolved.some((r) => r.occurrenceDate === '2026-11-30')).toBe(false);
  });
});
