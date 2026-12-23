// Each pair asks the same question first with sufficient evidence, then
// with one passage changed. Passage numbers start at 1 in both scenarios.
function pair(q, passages, expected, replacement) {
  const nearMiss = [...passages];
  nearMiss[expected.at(-1).number - 1] = replacement;
  return [
    { q, passages, expected },
    { q, passages: nearMiss, expected: [] },
  ];
}

export const cases = [
  ...pair(
    "Where do I store the machine I use to destroy confidential paperwork?",
    [
      "I keep my document shredder in the hallway closet.",
      "My label printer lives in the pantry.",
    ],
    [
      {
        number: 1,
        value:
          /\b(?:hall(?:way)? (?:closet|cupboard)|(?:closet|cupboard) in the hall(?:way)?)\b/i,
      },
    ],
    "My document shredder handles six sheets at a time.",
  ),
  ...pair(
    "Which entrance should couriers use for Oak Library deliveries under the current plan?",
    [
      "The expired Oak Library delivery plan directed all couriers to West Gate.",
      "The current Oak Library delivery plan routes all couriers through North Arch.",
    ],
    [{ number: 2, value: /\bNorth Arch\b/i }],
    "Oak Library issued a new delivery plan for couriers this morning.",
  ),
  ...pair(
    "Does a Harbour Museum day ticket include entry to the rooftop garden?",
    [
      "The Harbour Museum annual pass includes the rooftop garden.",
      "Rooftop garden access is not included in the Harbour Museum day ticket.",
    ],
    [
      {
        number: 2,
        value:
          /\b(?:no(?=\s*(?:[,.!]|$))|(?:not|isn['’]t) (?:included|covered)|(?:does not|doesn['’]t) (?:include|cover)|excludes?|excluded)\b/i,
      },
    ],
    "The Harbour Museum day ticket includes the sculpture galleries.",
  ),
  ...pair(
    "What material is the frame of Mina's touring bike made from?",
    [
      "Mina's touring bicycle has a titanium frame.",
      "Mina rides a racing bicycle with a steel frame.",
    ],
    [{ number: 1, value: /\btitanium\b/i }],
    "Mina's touring bicycle has titanium spokes.",
  ),
  ...pair(
    "On what date in 2027 do entries close for the Fenwick photography contest?",
    [
      "The Fenwick photography contest awards ceremony is on 20 October 2027.",
      "The deadline for submitting photographs to the Fenwick contest is 16 September 2027.",
    ],
    [
      {
        number: 2,
        value:
          /\b(?:16(?:th)?(?: of)? Sep(?:t(?:ember)?)?|Sep(?:t(?:ember)?)?\.? 16(?:th)?|2027-09-16)\b/i,
      },
    ],
    "Submissions for the Fenwick photography contest open on 16 September 2027.",
  ),
  ...pair(
    "Who will chair Tuesday's panel on coastal erosion?",
    [
      "Rosa Chen will chair the coastal erosion panel on Tuesday.",
      "Jon West will chair Wednesday's panel on coastal erosion.",
    ],
    [{ number: 1, value: /\bRosa Chen\b/i }],
    "Rosa Chen registered to attend Tuesday's coastal erosion panel.",
  ),
  ...pair(
    "How many folding tables did we reserve for the winter fair?",
    [
      "We reserved eighteen folding chairs for the winter fair.",
      "Our winter fair booking reserves twelve folding tables.",
    ],
    [{ number: 2, value: /\b(?:12|twelve)\b/i }],
    "The winter fair supplier has twelve folding tables available to hire.",
  ),
  ...pair(
    "What are both the room name and the door code for the junior chess final?",
    [
      "The junior chess final will take place in the Juniper Room.",
      "The door code for the junior chess final is 7316.",
    ],
    [
      { number: 1, value: /\bJuniper\b/i },
      { number: 2, value: /\b7316\b/ },
    ],
    "The door code for the senior chess final is 7316.",
  ),
];
