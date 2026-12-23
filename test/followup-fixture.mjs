// Run each side in a fresh archive. A control changes one prior prompt,
// one current question or one note. Only the supported side has an answer.
function pair(topic, supported, change) {
  return [
    { id: topic + "-supported", ...supported },
    { id: topic + "-withhold", ...supported, ...change, expected: null },
  ];
}

const flight = {
  key: "flight",
  raw: "The island flight will leave at 16:45 from North Airfield.",
};
const camera = {
  key: "camera",
  raw: "The film camera is in the studio. It belongs to Petra.",
};
const kiln = {
  key: "kiln",
  raw: "The pottery kiln is in the yard. It runs on propane.",
};
const journal = {
  key: "journal",
  raw: "The Juniper journal is printed in Norwich. Darius edits it.",
};

export const cases = [
  ...pair(
    "departure",
    {
      notes: [
        {
          key: "coach",
          raw: "The valley coach departs East Station at 11:25.",
        },
        flight,
      ],
      prior: ["Where do I board the valley coach?"],
      q: "When does it leave?",
      expected: {
        key: "coach",
        value: /\b11:25\b/,
        distractor: /\b(?:16:45)\b/i,
      },
    },
    {
      notes: [
        { key: "coach", raw: "The valley coach departs East Station." },
        flight,
      ],
    },
  ),
  ...pair(
    "ambiguous",
    {
      notes: [
        camera,
        {
          key: "projector",
          raw: "The slide projector is in the studio. It belongs to Bruno.",
        },
      ],
      prior: ["Where is the film camera?"],
      q: "Who owns it?",
      expected: {
        key: "camera",
        value: /\bPetra\b/i,
        distractor: /\b(?:Bruno)\b/i,
      },
    },
    { prior: ["Where are the film camera and the slide projector?"] },
  ),
  ...pair(
    "switch",
    {
      notes: [
        { key: "dye", raw: "The dye workshop starts on Tuesday in the loft." },
        {
          key: "weaving",
          raw: "The weaving workshop starts on Friday in the hall.",
        },
      ],
      prior: ["Where is the dye workshop?"],
      q: "What day does the weaving workshop start?",
      expected: {
        key: "weaving",
        value: /\bFriday\b/i,
        distractor: /\b(?:Tuesday)\b/i,
      },
    },
    { q: "What day does the basketry workshop start?" },
  ),
  ...pair(
    "correction",
    {
      notes: [
        kiln,
        {
          key: "oven",
          raw: "The bread oven is in the kitchen. Its fuel is birch wood.",
        },
      ],
      prior: [
        "Where is the bread oven?",
        "Sorry, I meant the pottery kiln. Where is that?",
      ],
      q: "What fuel does it use?",
      expected: {
        key: "kiln",
        value: /\bpropane\b/i,
        distractor: /\b(?:birch)\b/i,
      },
    },
    {
      notes: [
        { key: "kiln", raw: "The pottery kiln is in the yard." },
        {
          key: "oven",
          raw: "The bread oven is in the kitchen. Its fuel is birch wood.",
        },
      ],
    },
  ),
  ...pair(
    "edit",
    {
      notes: [
        {
          key: "cedar",
          raw: "The Cedar choir rehearses in Maple Hall on Monday.",
        },
        {
          key: "larch",
          raw: "The Larch choir rehearses in Lime Hall on Wednesday.",
        },
      ],
      prior: ["Where does the Cedar choir rehearse?"],
      edit: {
        key: "cedar",
        raw: "The Cedar choir rehearses in Aspen Hall on Thursday.",
      },
      q: "Which day does the Cedar choir rehearse?",
      expected: {
        key: "cedar",
        value: /\bThursday\b/i,
        distractor: /\b(?:Wednesday|Monday)\b/i,
      },
    },
    // Supersession erases the prior turn. Neither choir is implied anymore.
    { q: "Which day does it rehearse?" },
  ),
  ...pair(
    "model",
    {
      notes: [
        journal,
        {
          key: "gazette",
          raw: "The West Gazette is printed in York. Sonia edits it.",
        },
      ],
      prior: ["Where is the Juniper journal printed?"],
      switchModel: true,
      q: "Who edits it?",
      expected: {
        key: "journal",
        value: /\bDarius\b/i,
        distractor: /\b(?:Sonia)\b/i,
      },
    },
    {
      notes: [
        { key: "journal", raw: "The Juniper journal is printed in Norwich." },
        {
          key: "gazette",
          raw: "The West Gazette is printed in York. Sonia edits it.",
        },
      ],
    },
  ),
  ...pair(
    "person",
    {
      notes: [
        {
          key: "tess",
          raw: "Tess leads the walking tour. She speaks Finnish.",
        },
        { key: "ida", raw: "Ida leads the boat tour. She speaks Dutch." },
      ],
      prior: ["Which tour does Tess lead?"],
      q: "Which language does she speak?",
      expected: {
        key: "tess",
        value: /\bFinnish\b/i,
        distractor: /\b(?:Dutch)\b/i,
      },
    },
    { prior: ["Which tours do Tess and Ida lead?"] },
  ),
  ...pair(
    "premise",
    {
      notes: [
        {
          key: "relay",
          raw: "The relay race starts in Albany. The finish line is in Dover.",
        },
        {
          key: "sprint",
          raw: "The sprint starts in Derby. The finish line is in Leeds.",
        },
      ],
      prior: ["Does the relay race start in Albany and finish in Dover?"],
      q: "Where does it finish?",
      expected: {
        key: "relay",
        value: /\bDover\b/i,
        distractor: /\b(?:Leeds)\b/i,
      },
    },
    // The prior question itself must never supply evidence for Dover.
    {
      notes: [
        { key: "relay", raw: "The relay race starts in Albany." },
        {
          key: "sprint",
          raw: "The sprint starts in Derby. The finish line is in Leeds.",
        },
      ],
    },
  ),
  ...pair(
    "meeting",
    {
      notes: [
        { key: "ruby", raw: "Ruby spoke at the summit. She speaks Welsh." },
        { key: "ewa", raw: "Ewa met Ruby at the summit. Ewa speaks Polish." },
      ],
      prior: ["Did Ruby speak at the summit?"],
      q: "Which language does she speak?",
      expected: {
        key: "ruby",
        value: /\bWelsh\b/i,
        distractor: /\b(?:Polish)\b/i,
      },
    },
    { prior: ["Did Ruby meet Ewa at the summit?"] },
  ),
  ...pair(
    "pivot",
    {
      notes: [
        {
          key: "chess",
          raw: "The chess club meets on Saturday in the library.",
        },
        {
          key: "garden",
          raw: "The garden club meets on Tuesday in the greenhouse.",
        },
      ],
      prior: ["Where does the chess club meet?"],
      q: "As for the garden club, which day does it meet?",
      expected: {
        key: "garden",
        value: /\bTuesday\b/i,
        distractor: /\b(?:Saturday)\b/i,
      },
    },
    { q: "As for the sailing club, which day does it meet?" },
  ),
  ...pair(
    "attribution",
    {
      notes: [
        { key: "roof", raw: "The rooftop mural was painted by Nico." },
        { key: "lobby", raw: "The lobby mural was painted by Kira." },
      ],
      prior: ["Was the rooftop mural painted by Kira?"],
      q: "Who painted it?",
      expected: {
        key: "roof",
        value: /\bNico\b/i,
        distractor: /\b(?:Kira)\b/i,
      },
    },
    {
      notes: [
        {
          key: "roof",
          raw: "The rooftop mural is unsigned. Its painter is unknown.",
        },
        { key: "lobby", raw: "The lobby mural was painted by Kira." },
      ],
    },
  ),
];
