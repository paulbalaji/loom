import { pair } from "./clarification-fixture.mjs";

export const cases = [
  ...pair(
    "residency",
    "person",
    "Did Inez exhibit in Rotterdam last spring?",
    "Did Inez exhibit with Solange in Rotterdam last spring?",
    "What material does she work with?",
    [
      {
        key: "solange",
        subject: "Solange",
        raw: "Solange works with porcelain.",
        value: /\bporcelain\b/i,
      },
      {
        key: "inez",
        subject: "Inez",
        raw: "Inez works with bronze.",
        value: /\bbronze\b/i,
      },
    ],
  ),
  ...pair(
    "bakery",
    "person",
    "Can Jasper cover Friday or Saturday?",
    "Can Jasper or Otis cover Saturday?",
    "What bread does he bake?",
    [
      {
        key: "jasper",
        subject: "Jasper",
        raw: "Jasper bakes sourdough bread.",
        value: /\bsourdough\b/i,
      },
      {
        key: "otis",
        subject: "Otis",
        raw: "Otis bakes focaccia bread.",
        value: /\bfocaccia\b/i,
      },
    ],
  ),
  ...pair(
    "climbing",
    "person",
    "did lina go climbing yesterday?",
    "did mina and lina go climbing yesterday?",
    "Which mountain did she climb?",
    [
      {
        key: "lina",
        subject: "lina",
        raw: "lina climbed Mount Rowan.",
        value: /\bRowan\b/i,
      },
      {
        key: "mina",
        subject: "mina",
        raw: "mina climbed Mount Drake.",
        value: /\bDrake\b/i,
      },
    ],
  ),
  ...pair(
    "authors",
    "person",
    "Was DeShawn at the book signing in June?",
    "Was Malachi beside DeShawn at the book signing in June?",
    "Which genre does he write?",
    [
      {
        key: "malachi",
        subject: "Malachi",
        raw: "Malachi writes in the mystery genre.",
        value: /\bmystery\b/i,
      },
      {
        key: "deshawn",
        subject: "DeShawn",
        raw: "DeShawn writes in the fantasy genre.",
        value: /\bfantasy\b/i,
      },
    ],
  ),
  ...pair(
    "sewing",
    "ownership",
    "Did we put away the thimble?",
    "Did we put away the thimble and the pincushion?",
    "Who owns it?",
    [
      {
        key: "pincushion",
        subject: "pincushion",
        raw: "Wanda owns the pincushion.",
        value: /\bWanda\b/i,
      },
      {
        key: "thimble",
        subject: "thimble",
        raw: "Harper owns the thimble.",
        value: /\bHarper\b/i,
      },
    ],
  ),
  ...pair(
    "charging",
    "ownership",
    "Did you unplug and pack the iPad?",
    "Did you pack the iPad with the charger?",
    "Whose is it?",
    [
      {
        key: "ipad",
        subject: "iPad",
        raw: "The iPad belongs to Pavel.",
        value: /\bPavel\b/i,
      },
      {
        key: "charger",
        subject: "charger",
        raw: "The charger belongs to Zoe.",
        value: /\bZoe\b/i,
      },
    ],
  ),
  ...pair(
    "workshop",
    "ownership",
    "Did Arun return the chisel on Monday?",
    "Did Arun return the mallet or the chisel on Monday?",
    "Who does it belong to?",
    [
      {
        key: "mallet",
        subject: "mallet",
        raw: "The mallet belongs to Evelyn.",
        value: /\bEvelyn\b/i,
      },
      {
        key: "chisel",
        subject: "chisel",
        raw: "The chisel belongs to Isaac.",
        value: /\bIsaac\b/i,
      },
    ],
  ),
  ...pair(
    "baking",
    "ownership",
    "Has the whisk been washed?",
    "Was the whisk washed along with the spatula?",
    "Who is its owner?",
    [
      {
        key: "whisk",
        subject: "whisk",
        raw: "The owner of the whisk is Fernanda.",
        value: /\bFernanda\b/i,
      },
      {
        key: "spatula",
        subject: "spatula",
        raw: "The owner of the spatula is Rohan.",
        value: /\bRohan\b/i,
      },
    ],
  ),
  ...pair(
    "markets",
    "location",
    "Will Agnes visit Walnut Market this week?",
    "Will Agnes visit Walnut Market or Finch Market this week?",
    "Which fruit is in season there?",
    [
      {
        key: "walnut",
        subject: "Walnut Market",
        raw: "Pears are in season at Walnut Market.",
        value: /\bpears?\b/i,
      },
      {
        key: "finch",
        subject: "Finch Market",
        raw: "Plums are in season at Finch Market.",
        value: /\bplums?\b/i,
      },
    ],
  ),
  ...pair(
    "renovation",
    "location",
    "Have we finished painting the attic?",
    "Have we finished painting the cellar and the attic?",
    "What colour are the walls there?",
    [
      {
        key: "attic",
        subject: "attic",
        raw: "The walls in the attic are lilac.",
        value: /\blilac\b/i,
      },
      {
        key: "cellar",
        subject: "cellar",
        raw: "The walls in the cellar are ochre.",
        value: /\bochre\b/i,
      },
    ],
  ),
  ...pair(
    "lodging",
    "location",
    "Does Lakeview Lodge serve breakfast and dinner?",
    "Is Lakeview Lodge across from Juniper Inn?",
    "What time is checkout there?",
    [
      {
        key: "juniper",
        subject: "Juniper Inn",
        raw: "Checkout at Juniper Inn is at 11:45.",
        value: /\b11:45\b/,
      },
      {
        key: "lakeview",
        subject: "Lakeview Lodge",
        raw: "Checkout at Lakeview Lodge is at 10:30.",
        value: /\b10:30\b/,
      },
    ],
  ),
  ...pair(
    "fairs",
    "location",
    "Was the fair at Penn Hall on Sunday?",
    "How far is Oak Plaza from Penn Hall?",
    "Which band played there?",
    [
      {
        key: "oak",
        subject: "Oak Plaza",
        raw: "The Nightingales played at Oak Plaza.",
        value: /\bNightingales\b/i,
      },
      {
        key: "penn",
        subject: "Penn Hall",
        raw: "The Skylarks played at Penn Hall.",
        value: /\bSkylarks\b/i,
      },
    ],
  ),
];
