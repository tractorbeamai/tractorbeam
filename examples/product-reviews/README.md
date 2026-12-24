# Which features divide buyers?

Run `npm install`, set `OPENAI_API_KEY` in your environment and run `npm run dev` with Node.js 24 or later. Each run sends four synthetic reviews to OpenAI for analysis and embeds the feature labels. **Both operations cost money.** The database lives in memory for one run.

The two products in `sample/` each have one buyer who praises battery life and one who criticizes it. Check whether the model grouped their comments together and look at the quotes behind each count.

To try [Hu and Liu's customer reviews](https://www.cs.uic.edu/~liub/FBS/sentiment-analysis.html#datasets), set `REVIEWS_DIRECTORY` to the extracted `customer review data` directory. The demo reads up to four reviews per product.
