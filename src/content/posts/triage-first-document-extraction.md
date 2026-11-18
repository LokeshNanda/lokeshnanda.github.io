---
title: "Finding the 2% that matter: a triage-first pipeline for tens of millions of scanned pages"
description: "Why OCR-everything is the wrong shape for needle-in-a-haystack document mining, how a 72 DPI thumbnail plus a tiny CNN turned a compute problem into a token-budget problem, and how to make a 16-vCPU VM actually do 16 vCPUs of work."
date: 2026-11-12
draft: true
tags: [document-ai, gcp, gemini, ocr, batch-processing, architecture, python]
---

A lending business had a few million historical loan-application files sitting in a document store as scanned PDFs, tens of millions of pages in total. Somewhere inside a small fraction of those files were bank statements. The ask was simple to state: find every applicant whose file contains statements, pull the transaction tables out, and work out whether the file covers no months, some months, or a full six months of banking history. The output was training data for a downstream model.

The data-science team had a working prototype. It ran on a laptop, processed one page at a time, and would have taken somewhere between months and years on the full corpus. My job was to turn it into something that finishes in days, on a cloud budget nobody has to apologise for. This post is about the architecture decision that mattered most, and the engineering detail that most teams get wrong when they move a notebook onto a fleet of VMs.

## The prototype, and why its shape was wrong

The prototype did what every document pipeline does by instinct:

1. Fetch a PDF.
2. Render every page.
3. OCR every page.
4. Use the OCR text to decide what each page is.
5. For statement pages, extract the table.

Step 3 is the problem. OCR on a scanned page with a good open-source engine costs around ten seconds single-threaded. Multiply by tens of millions of pages and you have thousands of VM-hours before you have learned anything. And about 95% of those pages are application forms, identity documents, photographs of collateral, blank separators, and other things nobody asked for. We were spending the expensive step on everything in order to find the 2–3% we wanted.

The reframe that unlocked the design: **this is not an OCR problem, it is a needle-in-a-haystack problem with an OCR problem attached to the needles.** The first question for every page is not "what does it say" but "is this a bank statement". That is a layout question, and layout questions do not need text.

## Triage first

The pipeline I ended up with looks like this:

```mermaid
flowchart LR
  A[Fetch + group<br/>per applicant] --> B[72 DPI<br/>thumbnails]
  B --> C[Tiny CNN<br/>statement / application / other]
  C -->|~2-3% of pages| D[Render candidates<br/>at 150-200 DPI]
  C -->|uncertain band| E[LLM classify-only]
  E -->|yes| D
  D --> F[Multimodal LLM<br/>batch extraction<br/>strict JSON schema]
  F --> G[Validate: running balance,<br/>month coverage, early stop]
  G --> H[Parquet / warehouse<br/>applicant status + tables]
```

Three decisions carry the whole thing.

**1. The only all-pages step is a thumbnail and a tiny classifier.** Every page is rendered at 72 DPI, grayscale, and fed to a MobileNetV3-small. At that resolution an A4 page is roughly 595 × 842 pixels; characters are four or five pixels tall and unreadable. The structure is not. A bank statement is a dense ruled table with many narrow rows, a header band, right-aligned numeric columns and repeating stripes. An application form is boxes and handwriting. An identity document is a photo of a card. The classifier learns that signature. The standard document-image benchmark (hundreds of thousands of scanned pages in sixteen classes such as letter, memo, form and invoice) is solved at 224 × 224 pixels with small convolutional networks hitting around 90%. Ours is three classes and one of them is among the most visually distinctive layouts a scanned file contains. The per-page cost drops from ~10 s of OCR to ~0.1–0.25 s of render-plus-inference per core.

**2. The expensive step runs only on candidates, and the LLM does the extraction directly from the image.** Rather than OCR → table-structure model → post-processing, the candidate page image goes to a multimodal model in batch mode with a strict JSON response schema. Column alignment, merged cells and the thousand ways banks format a statement become the model's problem, not a regex's. One extraction path, one validation path.

**3. Validation is arithmetic, not vibes.** Every extracted table is checked by replaying the running balance: `opening + credits − debits = closing`, row by row, with a tolerance. A page that fails is flagged, not trusted. Month coverage is computed from the validated rows, and an applicant is marked complete the moment six months are covered so no more of their pages are sent for extraction. A run-level stop fires when the target count of qualifying applicants is reached, because the corpus was far larger than the number needed.

### Where the labels come from

The obvious objection: a classifier needs labelled data, and nobody had any. The answer is that the LLM labels the training set, once, on a sample.

A classify-only call is the opposite shape from an extraction call. The input is a 72 DPI thumbnail (two image tiles, a few hundred tokens) and the output is one enum value. Labelling every page of a 2% sample costs tens of dollars in batch mode. Extraction output is around 2,500 JSON tokens per page, which is where the money actually goes. So the sample gets labelled in full, the CNN is trained on those labels, and from then on the model does the per-page decision at ~10 ms on CPU and the LLM is only ever called for extraction on the pages the model selects.

I label the whole sample rather than a subset for one reason that matters more than the cost. The number that decides whether this design is safe at full scale is **recall on statement pages**. You can only measure recall if you have labels on the pages the classifier rejected. A subset chosen by the classifier cannot give you that. Full labels give a full confusion matrix.

Two more sources tighten the labels. The sample also goes through the OCR-and-keywords route (the prototype's logic), so every page gets a free second opinion and disagreements are adjudicated by a stronger model tier. And a human gold set of one to two thousand pages, stratified by document, is the only true ground truth; without it you are measuring the LLM against the LLM.

Training is CPU-only (no GPUs were available, and none are needed). Train on a class-balanced subset of a few hundred thousand pages, decode the thumbnails once into a uint8 array that fits in RAM so epochs are not bound by JPEG decoding, set `torch.set_num_threads` to the core count, and MobileNetV3-small finishes a dozen epochs in a few hours on a 16-vCPU VM. Split by **document**, never by page: pages of the same PDF are near-duplicates and leak.

Threshold for recall, not accuracy. A missed statement page is a missed applicant; a false positive is one cheap LLM call. Pick the score threshold on the validation set for ≥98% recall and read off precision. Pages in the uncertain band between that threshold and a lower bound go to the LLM for *classification* before anyone pays for extraction. Statement pages also come in runs, so neighbour smoothing at document level lifts recall further for free.

### The honest fallback

If the classifier had proven troublesome, the fallback was to skip it and let the LLM classify every page at full scale too. It works and needs no training. It costs a few thousand dollars more and burns tens of billions of tokens of quota on the all-pages step, versus a few hundred dollars of CPU time. Phase 1 measures the classifier's recall; if it falls short, that is the fallback, not more training.

## What the cost model said

Both approaches were priced side by side, honestly. At full scale, once a modern model tier is used for extraction, **both approaches are LLM-dominated**: output tokens were roughly 80% of the total in either design. Triage-first removes the OCR compute (a few thousand dollars and most of the elapsed time) but the extraction line is the same because the candidate pages are the same.

The two levers that actually move the number are the model tier (a 25× spread between the cheapest and the most capable tier on identical pages) and the output format (a compact row schema instead of verbose JSON cuts the output tokens by ~40%). The single most valuable experiment in the whole programme is therefore a small one: run the gold set through each tier and pick on measured accuracy, not on the price list. That is why the first phase is deliberately small.

## Making the fleet actually work: one process per core

The second half of the job is the part where most migrations from notebook to cloud quietly fail. The team had sized the fleet as eight VMs of 16 vCPUs and 64 GB each. Point the prototype at one of them and you will see one core at 100% and fifteen idle, and the run will take almost exactly as long as it did on the laptop.

Three things cause that, and all three have to be fixed together.

**The Python interpreter runs one thread of your code at a time.** The GIL means a loop over pages uses one core regardless of how many you have. Threads help only for I/O.

**The numeric libraries fight each other for threads.** OpenBLAS, MKL, OpenMP, OpenCV and onnxruntime each spin up a thread pool sized to the machine by default. Sixteen processes each starting sixteen threads is 256 threads on 16 cores, and throughput goes *down*. Every library must be pinned to one thread, and the process count does the parallelism:

```bash
OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1
```

```python
cv2.setNumThreads(0)
sess_opts.intra_op_num_threads = 1
sess_opts.inter_op_num_threads = 1
```

**Compute waits on I/O.** Fetching a PDF from object storage takes tens of milliseconds; if the compute process does its own fetching, it idles for every one of them.

The worker shape that fixes all three:

- A small pool of **fetcher threads** downloads documents ahead of the compute and stages them on local disk, keeping about two documents per core in flight.
- A **process pool of exactly `cpu_count()` workers**, started with the `spawn` method, each loading its models once at start-up and then looping on the staged queue. Each process owns one core.
- A **committer thread** batches results into the state database and object storage so no compute process waits on a round trip.
- A **heartbeat** every 30 seconds on the document lease, and a `SIGTERM` handler that finishes the current document and exits cleanly, because the fleet runs on Spot VMs that can be preempted with 30 seconds' notice.

The definition of "fully utilised" I gave the team was measurable, not aspirational: sustained ≥90% CPU across all vCPUs for the life of the task, resident memory under 48 GB of the 64, compute processes blocked waiting for input less than 2% of the time, and no VM alive with an empty queue for more than ten minutes. Log all four. Benchmark one VM on day one and replace every throughput assumption in the plan with the measured number.

### The work queue

Eight VMs pulling from the same queue need a claim that cannot be handed out twice and that survives a VM disappearing mid-document. Postgres does this in one statement:

```sql
UPDATE tasks
SET    state = 'leased', leased_by = $worker, leased_until = now() + interval '20 minutes'
WHERE  id IN (
  SELECT id FROM tasks
  WHERE  stage = $stage AND state = 'queued'
  ORDER  BY priority, id
  LIMIT  $n
  FOR UPDATE SKIP LOCKED
)
RETURNING id, doc_id;
```

`FOR UPDATE SKIP LOCKED` is the whole trick: concurrent workers skip rows another worker is claiming instead of blocking on them. Leases expire, so a preempted VM's work returns to the queue by itself. Every stage is idempotent, keyed by a content hash of the PDF, so re-running a document overwrites rather than duplicates. Claims are at **document** level, not page level, because a 30-page document is one lease and one fan-out inside the process, which keeps queue traffic to a fraction of what per-page claims would generate.

### Cheap per-page tricks that add up

- Most scanned PDFs are a single embedded JPEG per page. Pull the JPEG bytes out with PyMuPDF instead of rasterising the page; it is an order of magnitude faster.
- For thumbnails, let libjpeg decode at 1/4 scale in the DCT domain (`Image.draft("L", (w//4, h//4))` in Pillow). Five to eight times faster than full decode plus resize, and for the all-pages step that is the single biggest lever.
- Pack a document's thumbnails into one tar object rather than thirty small objects. Object-storage write quotas are per operation, not per byte.

### The job spec

The whole fleet is one managed batch job: eight tasks, parallelism eight, one task per VM, each task asking for the full 16 vCPUs and ~60 GB, Spot provisioning, a 50 GB balanced disk (documents stream from object storage, so a VM never holds more than a gigabyte in flight; balanced disks give their baseline IOPS at any size, so bigger buys nothing). Tasks exit 0 when they have seen an empty queue for ten minutes. Light orchestration (fetching from the source API, building the LLM batch files, validation, export) runs as serverless jobs on two vCPUs, so nobody pays for a 16-vCPU VM to wait on an API.

## Results and what I would tell a team starting this tomorrow

The headline is not a number, it is a change of shape. The per-page step went from "the thing we size the fleet for" to "cheap enough that the fleet question nearly disappears": tens of millions of pages in a few hundred VM-hours on four Spot VMs, with elapsed time set by the source API's throughput and the batch-inference turnaround rather than by anything we run. The extraction cost is the same in either design, because the candidate pages are the same; the difference is that we never paid to read the 97% of pages we did not want.

Takeaways:

1. **Ask "is this the page I want" before "what does this page say".** Layout classification at thumbnail resolution is cheap, well-studied and good enough to gate the expensive step.
2. **Let the LLM label your training set.** Classify-only calls on small images cost almost nothing next to extraction. Label the whole sample so recall is measurable; keep a small human gold set so you are not grading the model with the model.
3. **Threshold for recall; route the uncertain band to a cheap second opinion.** False positives cost one call; false negatives cost an applicant.
4. **Validate with arithmetic.** A running-balance check catches more extraction errors than any prompt engineering.
5. **At scale the token line dominates. Spend your first week on the tier decision**, with a gold set, and on the output schema. Those two levers are worth more than any compute optimisation.
6. **One process per core, every library pinned to one thread, I/O overlapped, models loaded once.** Define "fully utilised" as numbers you log, and benchmark one VM before you believe any plan.
7. **A Postgres table with `SKIP LOCKED` is all the orchestration a batch pipeline needs.** No Kubernetes, no distributed data framework, no GPUs.

None of this is exotic. The design is a small CNN, a managed batch service, a database table and a batch-inference endpoint. The work was in deciding what *not* to compute, and in making sure the machines we did pay for were actually busy.
