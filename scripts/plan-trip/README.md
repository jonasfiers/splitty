# plan-trip: a trip plan → a Splitty trip

For "plan me a trip to X": write the plan as JSON, run

```sh
scripts/plan-trip/plan-trip.sh plan.json          # QA (CT116), the default
scripts/plan-trip/plan-trip.sh plan.json --prod   # production (CT104)
```

and the trip appears in Splitty with its stays, journeys, activities and map pins.
The plan is checked on devbox first (`node create-trip.js --check plan.json`). The
trip is created through the API as the plan's user, so it gets the same checks as
the app. If an item fails, the half-made trip is deleted again.

Plan files hold a user and a group, so keep them out of this repo
(on devbox: `/root/dev/trip-plans/`).

## Format

```jsonc
{
  "title": "Peru – 3 weeks",
  "startDate": "2027-05-01",          // day 1; endDate defaults to the last day used
  "user": "someone@example.com",      // email or user-id prefix; must be a member of…
  "group": "09338e6f",                // …this group (id prefix, must match one group)
  "notes": "Trip-level notes: style, totals, what was left out.",
  "places": {
    "LIM":  ["Lima airport (LIM)", -12.0219, -77.1143],
    "HOTEL": { "name": "Hotel area: Miraflores", "lat": -12.1211, "lon": -77.0297, "address": "" }
  },
  "items": [
    { "kind": "stay", "title": "Lima – Miraflores", "place": "HOTEL",
      "day": 1, "time": "15:00", "endDay": 4, "endTime": "08:00", "notes": "Est. …" },
    { "kind": "transport", "mode": "flight", "title": "Lima → Arequipa", "from": "LIM", "to": "AQP",
      "day": 6, "time": "15:00", "endTime": "16:30", "carrier": "", "number": "" },
    { "kind": "activity", "title": "Larco Museum", "place": "LARCO", "day": 2, "time": "10:00", "endTime": "12:30" }
  ]
}
```

- `day` counts from 1. `endDay` defaults to `day` when only `endTime` is given.
  No `time` gives an all-day item.
- `mode` is one of flight, train, car, bus, ferry, other.
- A place key used by several items becomes one pin.
- Put estimates and sources in `notes`. Splitty has no estimated-cost field, only
  the expenses actually paid.
- Leave long-haul flights out when they would stretch the map to another continent.
  Say so in the trip notes instead.
