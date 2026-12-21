# Find themes that divide buyers across products

Which complaints deserve a closer look before you redesign a product? Buyers may praise battery life in one review and criticize it in another. Look for that disagreement on several products, then read what people were doing when the battery lasted or ran out.

The [demo](../examples/product-reviews/ReviewDemo.ts) compares 314 Amazon reviews of five electronics products. You don't have to name the features in advance. It uses [Minqing Hu and Bing Liu's 2004 annotations](https://www.cs.uic.edu/~liub/FBS/sentiment-analysis.html#datasets) for individual opinions and runs [MiniLM](https://huggingface.co/Xenova/all-MiniLM-L6-v2) locally to group related labels. No API key is required.

From the repository root, run:

```sh
pnpm install
data=$(mktemp -d)
curl -fsSL https://www.cs.uic.edu/~liub/FBS/CustomerReviewData.zip -o "$data/reviews.zip"
unzip -q "$data/reviews.zip" -d "$data"
node examples/product-reviews/ReviewDemo.ts "$data/customer review data"
```

The first run downloads the model. The demo splits alternating reviews into two batches so both include all five products. These batches illustrate arrivals, not historical trends.

## Check the quotes before acting on the counts

Look for `battery life` in the final report. Each count comes with a sentence and a review ID. For example, `Nikon coolpix 4300:24` means the 24th review in the Nikon file.

| Product                                   | Reviews with praise | Reviews with complaints |
| ----------------------------------------- | ------------------: | ----------------------: |
| Creative Labs Nomad Jukebox Zen Xtra 40GB |                  11 |                       4 |
| Nikon Coolpix 4300                        |                   5 |                       1 |

The Nikon complaint says battery life “seems to be on the short side but adequate for most situations.” A positive review describes how long the camera ran with the LCD on. That suggests comparing battery tests with the screen on and off. One complaint alone tells you little about how widespread the problem is.

The [pipeline](../examples/product-reviews/ProductReviews.ts) counts each review once per theme and sentiment. A mixed review can count on both sides. `SharedTradeoffs` requires both sentiments and at least two distinct reviews **within each of at least two products**. Praise for one product and complaints about another won't qualify. `Evidence` keeps every supporting sentence for the qualifying products.

## Resolve new names without rereading old reviews

`ReadReview` returns a list of opinions. Each has a free-form label, a sentiment and a quote. The `Opinions` view uses `unnest` to turn each opinion into a row. `Vocabulary` groups rows by label and skips labels already in the `Themes` inbox before asking for embeddings.

In one run, the first batch produced 296 labels. The second added 167, for **463 embedding inputs across 2,099 annotated opinions**. The demo prints each merge. For example, `image quality` and `photo quality` joined `picture quality`.

Within a batch, the resolver considers the most frequently reviewed labels first. A label joins the closest existing theme if their cosine similarity exceeds 0.88. Otherwise it names a new theme. Earlier assignments stay fixed, so arrival order matters. Inspect the merges before trusting them: similar wording can describe different features, and the first spelling can stick even if it's a typo.

## Discover themes in unannotated reviews

The [Amazon reader](../examples/product-reviews/Amazon.ts) supplies the authors' labels in place of a language model. For raw reviews, send `{ id, product, text }` rows with unique review IDs, use `Worker.make(ReadReview, Local)` instead of `Worker.make(Annotated, Local)` and provide your `LanguageModel` layer to the engine. The prompt asks for attributes in the reviewer's own words. It sends only the text, so identical reviews share an extraction. Check generated quotes against the source and [inspect failed calls](trace-mining.md#account-for-the-missing-trace) before interpreting missing results.

This example draws on [Jungle Scout's review sentiment analysis](https://www.junglescout.com/ai-use-cases/) and [DocETL's product review pipeline](https://github.com/ucbepic/docetl/blob/main/docs/examples/mining-product-reviews.md). Embedding comparisons replace pairwise language model calls, and the report uses counts and source sentences rather than a generated summary.
