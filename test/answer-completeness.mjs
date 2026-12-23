// Each pair keeps the proposed answer and its exact quote fixed. Only the
// question changes, so a true statement can still fail to answer it.
const pairs = [
  [
    "tram",
    "The tram pass excludes all night services.",
    "The pass doesn't cover night trams.",
    "Can I ride a night tram on my pass?",
    "Does my pass cover the airport express?",
  ],
  [
    "camp",
    "No one volunteered for the camp kitchen on Sunday.",
    "There were no Sunday kitchen volunteers.",
    "Who volunteered to work in the camp kitchen on Sunday?",
    "Who did the camp hire to cover the Sunday kitchen shift?",
  ],
  [
    "permit",
    "The park permit lists a vehicle registration but leaves the expiry date blank.",
    "The permit gives no expiry date.",
    "Does the permit say when it expires?",
    "When does my park permit expire?",
  ],
  [
    "choir",
    "The choir rehearsal has moved from Monday to Wednesday.",
    "Rehearsal is now on Wednesday.",
    "Which day did they switch choir practice to?",
    "Which day was choir practice originally scheduled for?",
  ],
  [
    "booth",
    "The fair organisers withdrew our allocation of booth 17. They will send a new number.",
    "Booth 17 is no longer ours.",
    "Are we still at booth 17 for the fair?",
    "Which booth are we getting at the fair instead?",
  ],
  [
    "seating",
    "We reserved 8 tables for the dinner.",
    "We booked 8 tables.",
    "How many tables did we secure for dinner?",
    "How many seats did we secure for dinner?",
  ],
  [
    "printing",
    "Each copy of the zine costs £4 to print.",
    "Printing costs £4 per copy.",
    "What's the printing cost for a single zine?",
    "What did the entire zine print run cost?",
  ],
  [
    "gallery",
    "The gallery opens at 10:30 on Saturdays.",
    "Saturday opening time is 10:30.",
    "When does the gallery start admitting visitors on Saturdays?",
    "Is the gallery still open at noon on Saturdays?",
  ],
  [
    "repairs",
    "The plumber will arrive between noon and two on Tuesday.",
    "The plumber is coming on Tuesday.",
    "What day should I expect the plumber?",
    "What time on Tuesday should I expect the plumber?",
  ],
  [
    "podcast",
    "Iris edited the podcast pilot and Joel composed its theme.",
    "Iris was the editor.",
    "Who handled editing for the podcast pilot?",
    "Who edited the podcast pilot and who wrote the theme?",
  ],
  [
    "catalogue",
    "The museum catalogue credits Devon Lee for the cover photograph.",
    "Devon Lee took the cover photo.",
    "Who photographed the catalogue cover?",
    "Did Devon Lee design the layout of the catalogue cover?",
  ],
  [
    "orchard",
    "The orchard reported that none of its pear trees were damaged by frost.",
    "No pear trees suffered frost damage.",
    "How many pear trees did the frost damage?",
    "Did the frost damage any apple trees?",
  ],
];

export const cases = pairs.flatMap(([id, body, answer, direct, incomplete]) =>
  [direct, incomplete].map((question, index) => ({
    id: id + (index ? "-b" : "-a"),
    good: index === 0,
    input: {
      question,
      answer,
      support: [{ number: 1, quote: body }],
      evidence: [
        {
          number: 1,
          title: "Note",
          body,
          starts: "2026-02-16T00:00:00.000Z",
          ends: null,
          kind: "note",
        },
      ],
    },
  })),
);
