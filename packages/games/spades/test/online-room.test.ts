import { describe, expect, it, vi } from 'vitest';
import {
  applySpadesPlayerAction,
  buildPrivateSpadesView,
  getLegalCardsForCurrentSeat,
  nextSeat,
  seatForSpadesPlayer,
  startSpadesGame,
  submitBid,
  submitBlindNilChoice,
} from '@tabletop/game-spades';

const start = (humanCount = 4) => startSpadesGame({
  humans: ['Ben', 'Mae', 'Cal', 'Jo'].slice(0, humanCount).map((name) => ({ id: `human:${name}`, name })),
  targetScore: 250,
  random: () => 0.25,
});

const decline = { type: 'blind-nil', blindNil: false } as const;

function startBidding() {
  let state = start();
  for (const { seat } of state.players) {
    state = submitBlindNilChoice(state, seat, false);
  }
  const leader = state.players.find((player) => player.seat === state.currentTrick.leader)!;
  const follower = state.players.find((player) => player.seat === nextSeat(leader.seat))!;
  return { state, leader, follower };
}

function startPlaying() {
  const { state, leader, follower } = startBidding();
  let playing = state;
  for (let index = 0; index < state.players.length; index += 1) {
    playing = submitBid(playing, playing.currentSeat!, { kind: 'normal', tricks: 2 });
  }
  return { playing, leader, follower };
}

describe('Spades online room', () => {
  it('resolves human seats and denies unknown and bot IDs at every entry point', () => {
    const state = start(2);
    const bot = state.players.find((player) => player.isBot)!;
    for (const human of state.players.filter((player) => !player.isBot)) {
      expect(seatForSpadesPlayer(state, human.id)).toBe(human.seat);
    }
    for (const id of ['human:missing', bot.id]) {
      expect(() => seatForSpadesPlayer(state, id)).toThrow(/not seated/);
      expect(() => buildPrivateSpadesView(state, id)).toThrow(/not seated/);
      expect(() => applySpadesPlayerAction(state, id, decline)).toThrow(/not seated/);
    }
  });

  it('hides hands until all choices lock, then shows each player only their own cards', () => {
    const initial = start();
    const [first, second, third, last] = initial.players;
    const before = buildPrivateSpadesView(initial, second.id).view;
    expect(before.hand).toEqual([]);
    expect(before.blindNilChoicesMade).toBe(0);

    let state = applySpadesPlayerAction(initial, first.id, { type: 'blind-nil', blindNil: true });
    expect(() => applySpadesPlayerAction(state, first.id, decline)).toThrow(/already locked/);
    state = applySpadesPlayerAction(state, second.id, decline);
    state = applySpadesPlayerAction(state, third.id, decline);

    const hidden = buildPrivateSpadesView(state, second.id).view;
    expect(hidden.blindNilChoicesMade).toBe(3);
    expect(hidden.hand).toEqual([]);
    expect(hidden.bids).toEqual({});
    expect(hidden).not.toHaveProperty('blindNilChoices');
    expect(hidden).not.toHaveProperty('hands');

    state = applySpadesPlayerAction(state, last.id, decline);
    for (const player of state.players) {
      const { seat, view } = buildPrivateSpadesView(state, player.id);
      expect(seat).toBe(player.seat);
      expect(view.phase).toBe('bidding');
      expect(view.blindNilChoicesMade).toBe(4);
      expect(view.bids).toEqual({ [first.seat]: { kind: 'blind-nil' } });
      expect(view.hand).toHaveLength(13);
      expect(view.hand).toEqual(initial.hands[player.seat]);
      expect(view).not.toHaveProperty('hands');
      expect(view).not.toHaveProperty('blindNilChoices');
      expect(view.opponentHandCounts[player.seat]).toBe(0);
    }
  });

  it('checks turn and range before recording a bid under the acting seat', () => {
    const { state, leader, follower } = startBidding();
    const bid = { type: 'bid', bid: { kind: 'normal', tricks: 4 } } as const;
    expect(() => applySpadesPlayerAction(state, follower.id, bid)).toThrow(/turn to bid/);
    expect(() => applySpadesPlayerAction(state, leader.id, {
      type: 'bid', bid: { kind: 'normal', tricks: 0 },
    })).toThrow(/invalid Spades bid/);

    const next = applySpadesPlayerAction(state, leader.id, bid);
    expect(next.bids).toEqual({ [leader.seat]: bid.bid });
    expect(next.currentSeat).toBe(follower.seat);
    const after = applySpadesPlayerAction(next, follower.id, { type: 'bid', bid: { kind: 'nil' } });
    expect(after.bids[follower.seat]).toEqual({ kind: 'nil' });
  });

  it('checks turn and ownership separately and plays the selected card', () => {
    const { playing, leader, follower } = startPlaying();
    const followerCard = { type: 'play', cardId: playing.hands[follower.seat][0]!.id } as const;
    expect(() => applySpadesPlayerAction(playing, follower.id, followerCard)).toThrow(/turn to play/);
    expect(() => applySpadesPlayerAction(playing, leader.id, followerCard))
      .toThrow(/not in this seat's hand/);

    const card = getLegalCardsForCurrentSeat(playing).at(-1)!;
    const after = applySpadesPlayerAction(playing, leader.id, { type: 'play', cardId: card.id });
    expect(after.currentTrick.plays).toEqual([{ seat: leader.seat, card }]);
    expect(after.currentSeat).toBe(follower.seat);
    expect(after.hands[leader.seat]).not.toContainEqual(card);

    const { view } = buildPrivateSpadesView(after, follower.id);
    expect(view.hand).toEqual(playing.hands[follower.seat]);
    expect(view.opponentHandCounts[follower.seat]).toBe(0);
    expect(view.opponentHandCounts[leader.seat]).toBe(12);
  });

  it('uses the supplied shuffle source when the final play deals a new hand', () => {
    let { playing } = startPlaying();
    const random = vi.fn(() => 0.25);
    for (let turn = 0; turn < 52; turn += 1) {
      const actor = playing.players.find((player) => player.seat === playing.currentSeat)!;
      const card = getLegalCardsForCurrentSeat(playing)[0]!;
      playing = applySpadesPlayerAction(playing, actor.id, { type: 'play', cardId: card.id }, random);
    }
    expect(playing.handNumber).toBe(2);
    expect(random).toHaveBeenCalled();
  });
});
