# Data products

Defined products, not a feed. Each is a separate licensed API. Potential markets, not confirmed buyers.

| Product | API | Buyers | Contents | Status |
|---|---|---|---|---|
| Connectivity reports | `GET /api/reports/connectivity?area=<geohash 3-5>&from&to` | ISPs, network planners, property operators | Per area-hour: median down/up Mbit/s, p90 latency, success rate, sessions (rounded) | Built |
| Venue activity | `GET /api/reports/venue-activity?hotspot&from&to` | Retailers, property managers (and the venue itself, free, in the app) | Sessions per hour at a business hotspot | Built |
| Consumer research | — | Brands, research firms | Answers to surveys people choose to take, each naming its sponsor | Consent purpose only |
| Campaign measurement | — | Advertisers, venues | Aggregated exposure/conversion | Consent purpose only |

Speed figures, in buyer reports and on the host's own card, count each session once (its own median and success share), so one busy guest can't set them. A speed or latency figure that fewer than 10 sessions measured on one day is `null`, even in a large enough group. Session ids rotate every UTC day, so the host's 7-day card stays hidden until 10 sessions share one day.

Licensed reports cover finished hours only: the hour in progress appears once it has ended, so repeated requests can't single out a guest who has just arrived. The host's own card includes it.

Every response states `minGroup` and how many groups were `suppressed`. Keys are sent in `x-node-buyer-key`; only their SHA-256 is stored. Requests are logged with the buyer, query and row counts.

## Flow

Permission record → limited collection → aggregation and privacy checks → buyer license → revenue.

Quality samples and visits are only sent from the app when the person has turned on the matching purpose.
