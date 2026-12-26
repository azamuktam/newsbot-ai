# Stage 3.2 — LLM-as-judge on summaries

Date: 2026-12-22
Judge: deepseek-flash, forced tool `submit_check` + zod, source = title + description (what the summarizer saw), 20 posted articles.

| Slug | Verdict | Problems | Cost |
|---|---|---|---|
| 690e64be9c98 | grounded | - | $0.000458 |
| 5e92f688064d | grounded | - | $0.000316 |
| 92509849c9bd | grounded | - | $0.000349 |
| 82e10bc74b6b | grounded | - | $0.000157 |
| 6d7df1e0862a | grounded | - | $0.000353 |
| c793191a5e50 | grounded | - | $0.000323 |
| d7dc37d9665a | grounded | - | $0.000218 |
| 56781639d09d | grounded | - | $0.000348 |
| fdce4444a37a | grounded | - | $0.000350 |
| a8f7b2aa8490 | grounded | - | $0.000162 |
| ebc02142b4d2 | NOT grounded | The figure "Over 7,000 were killed" does not appear in the source, which only says "thousands of Iranian protesters were gunned down" and "Thousands of people were killed".; The execution statistics — | $0.000519 |
| 8c76a119c318 | grounded | - | $0.000345 |
| d930e91d3afa | grounded | - | $0.000219 |
| ae56b79adf25 | NOT grounded | The claim '1.4 million displaced face winter and aid curbs' is not supported by the source; the article mentions 2.1 million people in Gaza living in dire conditions and says expectations of more aid, | $0.000490 |
| e8d828a0b4eb | NOT grounded | Summary says officials deny the city is 'encircled' — the source only has acting military administration head Mykhailo Semikin saying intensified attacks do not mean the enemy is approaching the city; | $0.000525 |
| 53a6581eda9e | NOT grounded | The source says record high temperatures were forecast for the mid-Atlantic and north-east on Wednesday and Thursday, not "record warmth in the Midwest"; the midwest is only mentioned as forecast to g | $0.000370 |
| eb4ee87258a2 | grounded | - | $0.000232 |
| de547eb7cf2b | grounded | - | $0.000343 |
| dbc8a9c07184 | grounded | - | $0.000357 |
| bed64937d5e3 | grounded | - | $0.000309 |

- **Grounded: 16/20**
- Judge cost: $0.006742 total (~$0.000337 per article)
- **Negative control** (source says rates unchanged at 4.5%, generated headline says raised to 6%): judge verdict = correctly NOT grounded; problems: Headline says the central bank raised rates to 6%, but the source says rates were kept unchanged at 4.5%.; Summary claims a 150 basis point increase; the source reports no change.; Summary attributes 
