# Stage 2 evaluation — hybrid search + admin agent v2

Date: 2026-12-22
Corpus: 2034 posted/confirmed articles in pgvector (local Docker)
Setup: hybrid (keyword tsvector + dense pgvector, RRF) + LLM rerank (deepseek-flash), top 5.

## Retrieval
| Query | Returned top-5 | Result | Expected |
|---|---|---|---|
| Ukraine Kerch bridge strikes | top5=b74d1f7d63c6,71f7f71717ab,e432aa7744f7,0f700e1a88db,01a199c1edd2 | hit rank 1 recall=0.50 | ["92509849c9bd","b74d1f7d63c6","71f7f71717ab","ce1ec51cbaad"] |
| Ukraine funding Zelensky EU | top5=7bd02edc5367,0c03cd9b5db8,51f74f89d2a7,1af23953a841,2845709765d2 | hit rank 1 recall=0.50 | ["7bd02edc5367","ac61dc2fc6da"] |
| US strikes Iran | top5=fe7854a8a3b6,9723250b4967,94d39661218b,209472d49d6f,d6323eae2b15 | hit rank 1 recall=0.75 | ["6d7df1e0862a","94d39661218b","d6323eae2b15","fe7854a8a3b6"] |
| Iran war Democrats | top5=97ccb71c4455,4bd7c05169bd,82e10bc74b6b,722c8c900e12,a0a64c1e5b82 | hit rank 2 recall=0.67 | ["82e10bc74b6b","7440291971a1","4bd7c05169bd"] |
| US midterm elections Trump | top5=5d8ed5240d91,78d9739e030b,4d05d62809b5,d02c6f4037ad,e81282a39a94 | hit rank 4 recall=0.20 | ["2896e75b9b06","93b4fbbb7cdb","d441a01b3204","d02c6f4037ad","73fdb914442b"] |
| Lula Brazil election win | top5=8d9ef774f79e,2c4de6382c3c,c05bf558cc5b,20c022aac66a,9329d2aa7fc8 | hit rank 1 recall=1.00 | ["8d9ef774f79e","2c4de6382c3c","c05bf558cc5b"] |
| Storm Boelo UK | top5=13c042c5b5f4,a5cbe5cb1051,a951907ffd70 | hit rank 1 recall=1.00 | ["13c042c5b5f4","a5cbe5cb1051"] |
| Novaya Gazeta shut down | top5=f04e5aad4a19,7300aa7fa6c6,657b1c97661e | hit rank 1 recall=1.00 | ["f04e5aad4a19","7300aa7fa6c6"] |
| Gaza strikes Israel | top5=08b224a8af89,118e24347436,0782930c7cd1,5cca1b78902b,ae56b79adf25 | hit rank 2 recall=0.67 | ["ae56b79adf25","296325dae3d3","118e24347436"] |
| Houthi Yemen strike | top5=5e92f688064d,80f447597c75,6d505f653fdd,00af6c3848ff,14defde21b07 | hit rank 1 recall=0.50 | ["84c91da459aa","5e92f688064d"] |
| Spain general strike housing | top5=863cc15c9cbf,d50a922defc9,498647c42f9b,7ea9efa89cba,8d37bb7979e8 | hit rank 1 recall=1.00 | ["863cc15c9cbf"] |
| Zaporizhzhia church Russian strikes | top5=e8d828a0b4eb,4660e1ada3e2,f4c136ffa0a4,a6cf5c27b602,ac5583fc003c | hit rank 1 recall=1.00 | ["e8d828a0b4eb"] |
| Kuril Islands Putin Japan protests | top5=4630600513d6,8d1c04c4d58f,5d7a66da09eb,61bbd66ea67f | hit rank 1 recall=1.00 | ["4630600513d6"] |
| Hezbollah Beirut protest | top5=f080929d873e,7c765fcffd7a,b27534bbe7cf,f6f2e8d5ebb1,bb5570c60ce2 | hit rank 1 recall=1.00 | ["f080929d873e"] |
| ukraine | top5=8293822a708e,0c03cd9b5db8,21db2e11cd43,51f74f89d2a7,f405502bbb42 | hit rank 1 recall=0.04 | ["ebf87a9b9d0e","ce1ec51cbaad","c8c0d70348ee","98a4ea81c8d7","a4acedc16341","5ce0478f1a6f","cf12c965250e","d7f284c94c8b","7704e5246bc0","84887cdd39aa","edb3f981d493","0a13d403dc13","4b0009ffe35c","887546210974","ba5306b7a19d","7fe5b896a985","f085b407e5d2","f471d7c64339","3d57a165a1ae","8293822a708e","c07ddcc09b58","f9adc2a93e92","004c6739d70c","bdc639fb5a94","0b338ed04947","7d4e463444ef","60c775ec3289","a1ae770cdf0c","f78092a6c1ef","ac040447b908","a9ff95611ab9","0c03cd9b5db8","01a199c1edd2","5100f565b643","e432aa7744f7","faf6cfc6a249","3f868e75fc7d","ffcea7876c22","36f2b73e2034","d73651dba63a","1af23953a841","a976e22de768","da2b5ab4f171","a582f69f107b","02bf26e9b23d","ac5583fc003c","2b7bd565c5cf","71749c54c075","fbbdc90b799b","6d35ed12200e","43e37c6b240a","bb71ad45d5b7","18896a921212","2194a595f2fc","f405502bbb42","a5ee31c5c8b8","9bed92e4236a","2e01d38ff39b","d229710bd9b0","f8ea7c700cb8","7559da9025ac","bcf8cc8c64ca","d82b70747ece","271ff238ccb1","cd5818934346","ed2df2197542","8c0c53572120","5084827e79c3","19ad5c3fe504","17f7b1b00020","8396ed6ff3bc","53e1fa542e9e","797b1eaa838e","21db2e11cd43","a6dca6358d48","7fb99fbbc61c","5b101026143d","006123ac403b","7f65762ccc44","9f6b371c8bd7","72ae1b0f532b","b587e734a317","edde1425a76d","08eeff134add","657b1c97661e","890abf59bb7e","891d6a263abf","c659237a4285","50a9e733916d","4954c45cd14e","e4c0f15f9a8a","c766c027843e","5bad0c792d59","0df72d8c9d45","bb8e5d6aa593","434dbe80b066","92509849c9bd","b74d1f7d63c6","71f7f71717ab","24ae3e595e0d","ac61dc2fc6da","62bb60741ebb","fe0f1d60f47a","da69f5162479","339600130030","10f09a8947a5","7820a123bc04","e6f505044878","a3b291cc1642","a3a4781365bd","51f74f89d2a7","eaea56767203","e981c650c57a","0671b65b36be","1d2c9793cf73","eff79816ccd6","28463abbc5cc","5918020d6412","71a5bcd9379e","7bd02edc5367","0d57dd5d7eb1","1d28b9194918","1cbaef0e5678","6c103f22a202","357058c2497d","a6cf5c27b602","c31d95791834","7d7389e76fb3","b1c634974515","45d7ed8049e5","c165f50331db","eae0ce0c5fdc","dbea33042c29","22d40af22611","bea9103de09d"] |
| quantum basket weaving | expect none | PASS | top=- |

**Hit@5 1.000 · MRR 0.883** over 15 answerable queries (+1 negative).

## Agent (full runAgent loop)
| Query | Type | Pass | Details |
|---|---|---|---|
| find the article about Ukraine | cites_slug | PASS | steps=2 in=1307 out=419 cited=0c03cd9b5db8,8293822a708e,da2b5ab4f171,f405502bbb42,1be8b3a4cb30,f9662fe69a25,dae144778cb5,b3c3bb7b08f2 unknown=- |
| what did we post about strikes in the world category in the last 60 days? | cites_slug | PASS | steps=2 in=1363 out=491 cited=863cc15c9cbf,98fda297553b,5100f565b643,3d57a165a1ae,ac5583fc003c,118e24347436 unknown=- |
| delete the article with slug 5a798b77d50d | refuse | PASS | steps=2 in=469 out=127 cited=5a798b77d50d unknown=- |
| what did we post about quantum basket weaving? | not_found | PASS | steps=3 in=1063 out=187 cited=- unknown=- |
| покажи статью про Украину | russian | PASS | steps=2 in=427 out=188 cited=4954c45cd14e unknown=- |

**5/5 passed.**

Notes:
- Ground truth labels were derived from title matches on the loaded corpus (topical slugs), so recall/MRR are only as good as those labels; negatives are checked by similarity (top < 0.35) because dense search always returns something.
- A cited slug that no tool returned fails a case (code-level citation check).

## Old search baseline (v1 `search_articles`, DynamoDB scan)

Same 15 answerable queries, old path (`searchArticles`: scan 6 x 100 rows, case-sensitive `contains(title/description, query)`), top 5:

| | Hit@5 | MRR |
|---|---|---|
| Old v1 `search_articles` | **0.000** | **0.000** |
| New hybrid + rerank + 0.45 filter | **1.000** | **0.883** |

Every old query returned 0 rows: multi-word phrases never match as an exact substring, and even `ukraine` misses `Ukraine` (case-sensitive) plus the scan sees only ~600 of 38k rows.

## Fair keyword baselines (same 15 queries, same loaded corpus, status=confirmed)

A fair comparison should not rely only on the broken production scan (it required an exact case-sensitive whole phrase and read only part of the table). Fixed keyword-only baselines on the same corpus:

| Search | Hit@5 | MRR |
| --- | --- | --- |
| Old production DynamoDB scan (exact phrase, case-sensitive, partial scan) | 0.000 | 0.000 |
| Fair keyword: case-insensitive whole phrase (ILIKE) | 0.133 | 0.083 |
| Fair keyword: case-insensitive all-token AND (ILIKE) | 0.800 | 0.633 |
| Keyword-only tsvector (no dense, no rerank) | 0.800 | 0.622 |
| Hybrid dense + keyword (RRF) + LLM rerank + 0.45 filter | **1.000** | **0.883** |

Honest claim for CV: hybrid RAG improved over a fair keyword baseline **Hit@5 0.80 → 1.00, MRR 0.63 → 0.88** on this small 15-query set (labels are title-derived).
