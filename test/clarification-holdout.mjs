import { pair } from "./clarification-fixture.mjs";

export const holdout = [
  ...pair(
    "rivals",
    "person",
    "Did Chiara race at Silver Lake last year?",
    "Did Chiara race against Fatima last year?",
    "Which club does she represent?",
    [
      {
        key: "fatima",
        subject: "Fatima",
        raw: "Fatima represents the Ravens rowing club.",
        value: /\bRavens\b/i,
      },
      {
        key: "chiara",
        subject: "Chiara",
        raw: "Chiara represents the Falcons rowing club.",
        value: /\bFalcons\b/i,
      },
    ],
  ),
  ...pair(
    "interns",
    "person",
    "Does Martin work on Tuesdays and Thursdays?",
    "Do Ellis and Martin work the same shift?",
    "Which department is he in?",
    [
      {
        key: "martin",
        subject: "Martin",
        raw: "Martin is in the payroll department.",
        value: /\bpayroll\b/i,
      },
      {
        key: "ellis",
        subject: "Ellis",
        raw: "Ellis is in the marketing department.",
        value: /\bmarketing\b/i,
      },
    ],
  ),
  ...pair(
    "cloakroom",
    "ownership",
    "Did Keiko find the yellow scarf?",
    "Did Keiko find the yellow scarf beside the wool coat?",
    "Who owns it?",
    [
      {
        key: "scarf",
        subject: "yellow scarf",
        raw: "Dylan owns the yellow scarf.",
        value: /\bDylan\b/i,
      },
      {
        key: "coat",
        subject: "wool coat",
        raw: "Nadia owns the wool coat.",
        value: /\bNadia\b/i,
      },
    ],
  ),
  ...pair(
    "equipment",
    "ownership",
    "Did Karim test and return the wireless microphone?",
    "Did Karim borrow the portable speaker or the wireless microphone?",
    "Whose name is on it?",
    [
      {
        key: "speaker",
        subject: "portable speaker",
        raw: "The name on the portable speaker is Yasmin.",
        value: /\bYasmin\b/i,
      },
      {
        key: "mic",
        subject: "wireless microphone",
        raw: "The name on the wireless microphone is Kofi.",
        value: /\bKofi\b/i,
      },
    ],
  ),
  ...pair(
    "coast",
    "location",
    "Has Beatriz been to Otter Cove?",
    "Is there a footpath between Otter Cove and Swan Beach?",
    "What colour is the flag there?",
    [
      {
        key: "swan",
        subject: "Swan Beach",
        raw: "The flag at Swan Beach is purple.",
        value: /\bpurple\b/i,
      },
      {
        key: "otter",
        subject: "Otter Cove",
        raw: "The flag at Otter Cove is amber.",
        value: /\bamber\b/i,
      },
    ],
  ),
  ...pair(
    "terminals",
    "location",
    "Can I buy tickets and passes at Lime Station?",
    "Is there a direct bus from Grove Terminal to Lime Station?",
    "Which line stops there?",
    [
      {
        key: "lime",
        subject: "Lime Station",
        raw: "The Sunset line stops at Lime Station.",
        value: /\bSunset\b/i,
      },
      {
        key: "grove",
        subject: "Grove Terminal",
        raw: "The Horizon line stops at Grove Terminal.",
        value: /\bHorizon\b/i,
      },
    ],
  ),
];
