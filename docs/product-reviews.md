# Find themes that divide buyers across products

Which complaints deserve a closer look before you redesign a product? Buyers may praise battery life in one review and criticize it in another. Look for that disagreement on several products, then read what people were doing when the battery lasted or ran out.

The [demo](../examples/product-reviews/src/ReviewDemo.ts) includes four synthetic reviews. This guide uses four Amazon reviews per product from [Minqing Hu and Bing Liu's dataset](https://www.cs.uic.edu/~liub/FBS/sentiment-analysis.html#datasets). The [reader](../examples/product-reviews/src/Amazon.ts) strips out the researchers' annotations. You can see which features the model discovers from the reviews alone and compare its answers with the original annotations.

## Run a sample with OpenAI

Set `OPENAI_API_KEY` in your environment. The demo uses Effect AI to send review text to OpenAI's `gpt-4o-mini` and feature labels to `text-embedding-3-small`.

**Both models can incur charges.** The sample sends 20 reviews. To process all 314 reviews across five products, set `reviewsPerProduct` to `undefined` in the demo. The engine uses memory, so starting another run requests fresh answers.

In a copy of `examples/product-reviews`, run:

```sh
npm install
data=$(mktemp -d)
curl -fsSL https://www.cs.uic.edu/~liub/FBS/CustomerReviewData.zip -o "$data/reviews.zip"
unzip -q "$data/reviews.zip" -d "$data"
REVIEWS_DIRECTORY="$data/customer review data" npm run dev
```

The demo evaluates `Reviews.insert(reviews)` once and waits for processing to finish before reading results. Check the call counts for `ReadReview` and `EmbedLabel`. These count distinct inputs, not HTTP requests. Effect AI can batch several labels into one request, and a review can take up to three attempts. If a model call fails permanently, the demo stops before printing a partial report.

## Check the quotes before acting on the counts

The sample may produce no shared disagreements. When a theme qualifies, each count comes with a sentence and a review ID. Check the model's quote and interpretation against the original. For example, in the full dataset, `Nikon coolpix 4300:24` identifies the 24th review in the Nikon file. It says battery life “seems to be on the short side but adequate for most situations.” A negative label alone misses that qualification.

The [pipeline](../examples/product-reviews/src/ProductReviews.ts) counts each review once per theme and sentiment. A mixed review can count on both sides. `SharedTradeoffs` requires both sentiments and at least two distinct reviews **within each of at least two products**. Praise for one product and complaints about another won't qualify. `Evidence` keeps every supporting sentence for the qualifying products.

## Resolve new names without rereading old reviews

`ReadReview` returns a list of opinions. Each has a free-form label, a sentiment and a quote. The `Opinions` view uses `unnest` to turn each opinion into a row. `Vocabulary` counts distinct reviews per label. Only the label goes to `Embed`, so a new review can change a count without requiring a new embedding.

If buyers call the same feature `image quality` and `photo quality`, separate counts could hide a disagreement. The pipeline compares the labels' embeddings to decide whether to count them together. The demo prints each label that joined a differently named theme.

The pipeline joins `Vocabulary` to itself and keeps pairs whose `cosineSimilarity` exceeds 0.88. Each label matches itself, so even an isolated label can start a theme. `arrayAgg` collects the matching names, scores and review counts into one input for `ResolveThemes`. The resolver considers frequent labels first, breaking ties alphabetically. Each label joins the closest qualifying representative or names a new theme. `unnest` turns its answer into the `Themes` view.

New reviews can change which name wins. The pipeline can replace earlier assignments without rereading old reviews, and the final names depend on the full vocabulary rather than batch boundaries. Inspect the merges before trusting them: related features such as a headset and its jack can still mean different things.

The local engine compares every pair of labels. Doubling the vocabulary quadruples the comparisons per full evaluation. The threshold limits how much reaches the resolver. Treat 0.88 as a starting point and check the merges again if you change the embedding model or its dimensions.

This example draws on [Jungle Scout's review sentiment analysis](https://www.junglescout.com/ai-use-cases/) and [DocETL's product review pipeline](https://github.com/ucbepic/docetl/blob/main/docs/examples/mining-product-reviews.md). Embedding comparisons replace pairwise language model calls, and the report uses counts and source sentences rather than a generated summary.
