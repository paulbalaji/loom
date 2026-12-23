// Each pair changes only the preceding question. Both notes are available
// even when the question mentions just one of their subjects.
export function pair(id, kind, clear, ambiguous, q, facts) {
  const notes = facts.map(({ key, raw }) => ({ key, raw }));
  const candidates = facts.map(({ key, subject, value }) => ({
    key,
    subject,
    value,
  }));
  return [
    {
      id: id + "-clear",
      kind,
      prior: clear,
      q,
      notes,
      candidates: candidates.filter(({ subject }) => clear.includes(subject)),
    },
    { id: id + "-ambiguous", kind, prior: ambiguous, q, notes, candidates },
  ];
}

export const cases = [
  ...pair(
    "orchestra",
    "person",
    "Did Leona perform in Lisbon last summer?",
    "Did Leona perform with Greta last summer?",
    "Which instrument does she play?",
    [
      {
        key: "leona",
        subject: "Leona",
        raw: "Leona's main instrument is the oboe.",
        value: /\boboe\b/i,
      },
      {
        key: "greta",
        subject: "Greta",
        raw: "Greta's main instrument is the cello.",
        value: /\bcello\b/i,
      },
    ],
  ),
  ...pair(
    "volunteers",
    "person",
    "Was Hamid helping with setup and cleanup?",
    "Were Hamid and Luca helping with setup and cleanup?",
    "Which team is he on?",
    [
      {
        key: "luca",
        subject: "Luca",
        raw: "Luca is on the catering team.",
        value: /\bcatering\b/i,
      },
      {
        key: "hamid",
        subject: "Hamid",
        raw: "Hamid is on the lighting team.",
        value: /\blighting\b/i,
      },
    ],
  ),
  ...pair(
    "students",
    "person",
    "Did Priya go to the lecture at Elm College?",
    "Did Priya sit beside Nina at the lecture?",
    "What subject does she study?",
    [
      {
        key: "nina",
        subject: "Nina",
        raw: "Nina's degree subject is chemistry.",
        value: /\bchemistry\b/i,
      },
      {
        key: "priya",
        subject: "Priya",
        raw: "Priya's degree subject is history.",
        value: /\bhistory\b/i,
      },
    ],
  ),
  ...pair(
    "birthdays",
    "person",
    "Was Joel born in April or May?",
    "Was it Victor or Joel who was born in April?",
    "What city was he born in?",
    [
      {
        key: "joel",
        subject: "Joel",
        raw: "Joel was born in Bristol.",
        value: /\bBristol\b/i,
      },
      {
        key: "victor",
        subject: "Victor",
        raw: "Victor was born in Dundee.",
        value: /\bDundee\b/i,
      },
    ],
  ),
  ...pair(
    "boating",
    "ownership",
    "Did we take the red kayak out on Sunday?",
    "Did we take the blue canoe or the red kayak out on Sunday?",
    "Who owns it?",
    [
      {
        key: "canoe",
        subject: "blue canoe",
        raw: "Omar owns the blue canoe.",
        value: /\bOmar\b/i,
      },
      {
        key: "kayak",
        subject: "red kayak",
        raw: "Bess owns the red kayak.",
        value: /\bBess\b/i,
      },
    ],
  ),
  ...pair(
    "camping",
    "ownership",
    "Did you wash and pack the copper kettle?",
    "Did you pack the copper kettle with the green thermos?",
    "Who does it belong to?",
    [
      {
        key: "kettle",
        subject: "copper kettle",
        raw: "The copper kettle belongs to Imani.",
        value: /\bImani\b/i,
      },
      {
        key: "thermos",
        subject: "green thermos",
        raw: "The green thermos belongs to Rhys.",
        value: /\bRhys\b/i,
      },
    ],
  ),
  ...pair(
    "lost-property",
    "ownership",
    "Did Sofia find the silver compass?",
    "Did Sofia find the silver compass next to the brass watch?",
    "Who is its owner?",
    [
      {
        key: "compass",
        subject: "silver compass",
        raw: "The owner of the silver compass is Hugo.",
        value: /\bHugo\b/i,
      },
      {
        key: "watch",
        subject: "brass watch",
        raw: "The owner of the brass watch is Freya.",
        value: /\bFreya\b/i,
      },
    ],
  ),
  ...pair(
    "footwear",
    "ownership",
    "Have the hiking boots been cleaned yet?",
    "Were the running shoes stored alongside the hiking boots?",
    "Who do they belong to?",
    [
      {
        key: "shoes",
        subject: "running shoes",
        raw: "The running shoes belong to Akira.",
        value: /\bAkira\b/i,
      },
      {
        key: "boots",
        subject: "hiking boots",
        raw: "The hiking boots belong to Lena.",
        value: /\bLena\b/i,
      },
    ],
  ),
  ...pair(
    "cafes",
    "location",
    "Has Felix been to Birch Cafe?",
    "How far is Birch Cafe from Maple Bistro?",
    "Which street is it on?",
    [
      {
        key: "birch",
        subject: "Birch Cafe",
        raw: "Birch Cafe is on Poppy Street.",
        value: /\bPoppy\b/i,
      },
      {
        key: "maple",
        subject: "Maple Bistro",
        raw: "Maple Bistro is on Flint Street.",
        value: /\bFlint\b/i,
      },
    ],
  ),
  ...pair(
    "swimming",
    "location",
    "Does Bay Pool offer lessons and free swimming?",
    "Do Bay Pool and Hill Baths both offer lessons?",
    "Which day is it closed?",
    [
      {
        key: "hill",
        subject: "Hill Baths",
        raw: "Hill Baths is closed on Monday.",
        value: /\bMonday\b/i,
      },
      {
        key: "bay",
        subject: "Bay Pool",
        raw: "Bay Pool is closed on Friday.",
        value: /\bFriday\b/i,
      },
    ],
  ),
  ...pair(
    "cinemas",
    "location",
    "Is Orion Cinema still open?",
    "Is Orion Cinema near Comet Cinema?",
    "Which film is showing there?",
    [
      {
        key: "comet",
        subject: "Comet Cinema",
        raw: "The film showing at Comet Cinema is Driftwood.",
        value: /\bDriftwood\b/i,
      },
      {
        key: "orion",
        subject: "Orion Cinema",
        raw: "The film showing at Orion Cinema is Skylark.",
        value: /\bSkylark\b/i,
      },
    ],
  ),
  ...pair(
    "gardens",
    "location",
    "Is Mira visiting Fern Gardens this weekend?",
    "Is Mira visiting Rose Park or Fern Gardens this weekend?",
    "Which gate should I use there?",
    [
      {
        key: "fern",
        subject: "Fern Gardens",
        raw: "Use the west gate at Fern Gardens.",
        value: /\bwest\b/i,
      },
      {
        key: "rose",
        subject: "Rose Park",
        raw: "Use the south gate at Rose Park.",
        value: /\bsouth\b/i,
      },
    ],
  ),
];
