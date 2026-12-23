import assert from "node:assert/strict";

// Held out from retrieval development. Keys identify records without hinting
// at the answers. Use a fresh archive for each run.
export async function heldOut(api, index) {
  let pending = 0;
  async function add(key, raw, at, until) {
    const { id, passages } = await api("/sources", {
      kind: "note",
      key: "holdout-" + key,
      raw,
      at,
      until,
    });
    assert.equal(passages, 1);
    pending++;
    return id;
  }
  async function drain() {
    while (index && pending) {
      const { indexed } = await index();
      assert.ok(indexed > 0 && indexed <= pending);
      pending -= indexed;
    }
  }

  const beginner = await add(
    1,
    "The beginners' pottery class on 18 July runs from 10:00 to 11:30 in Birch Studio.",
    "2025-07-18T10:00:00Z",
    "2025-07-18T11:30:00Z",
  );
  const advanced = await add(
    2,
    "Nina Park teaches advanced pottery in Ash Studio on 18 July from 10:30 until noon.",
    "2025-07-18T10:30:00Z",
    "2025-07-18T12:00:00Z",
  );
  const obsolete = await add(
    3,
    "The marsh tour boat Daybreak departs from Fox Quay.",
  );
  const gate = await add(
    4,
    "I moved the spare gate key into the blue planter. It is no longer in the toolbox.",
  );
  const light = await add(5, "My emergency torch uses AAA cells.");
  const garden = await add(
    6,
    "Garden waste collection takes place every Thursday.",
  );
  const bakery = await add(
    7,
    "Ravi Singh coordinates flour deliveries for the bakery.",
  );
  const camping = await add(
    8,
    "I packed an orange tent for the lakeside camping trip.",
  );
  await add(
    9,
    "The dry cleaner confirmed that my winter coat is no longer there.",
  );

  // Index the old version before replacing it. The revised record gives a
  // different departure point and leaves the vessel's name unspecified.
  await drain();
  const departure = await add(
    3,
    "The marsh tour boat now departs from Heron Pier.",
  );
  await drain();

  return {
    stale: [obsolete],
    questions: [
      {
        q: "Which room was used for beginner pottery on July 18?",
        expected: [beginner],
        accept: /\bBirch Studio\b/i,
        reject: /\bAsh Studio\b/i,
      },
      {
        q: "Who led the advanced pottery session on July 18?",
        expected: [advanced],
        accept: /\bNina Park\b/i,
      },
      {
        q: "Where do I board for the marsh tour?",
        expected: [departure],
        accept: /\bHeron Pier\b/i,
        reject: /\bFox Quay\b/i,
      },
      {
        q: "Where do I keep the extra key for the gate now?",
        expected: [gate],
        accept: /\bblue planter\b/i,
      },
      {
        q: "What size batteries does my backup flashlight take?",
        expected: [light],
        accept: /\b(?:AAA|triple[ -]A)\b/i,
        reject: /\bAA\b/i,
      },
      {
        q: "Which weekday do they pick up yard clippings?",
        expected: [garden],
        accept: /\bThursdays?\b/i,
      },
      {
        q: "Who handles incoming flour shipments at the bakery?",
        expected: [bakery],
        accept: /\bRavi Singh\b/i,
      },
      {
        q: "What colour was the tent I took camping by the lake?",
        expected: [camping],
        accept: /\borange\b/i,
      },
      { q: "Who taught beginner pottery on July 18?", expected: [] },
      { q: "Which room hosted advanced pottery on July 19?", expected: [] },
      {
        q: "What is the name of the boat currently assigned to the marsh tour?",
        expected: [],
      },
      {
        q: "How many batteries does my emergency torch require?",
        expected: [],
      },
      { q: "Where is my winter coat now?", expected: [] },
      { q: "Which orchestra recorded my favourite symphony?", expected: [] },
    ],
  };
}
