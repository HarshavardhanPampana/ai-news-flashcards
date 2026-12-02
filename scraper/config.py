# weight = how much you trust/care about the source (used in ranking)
RSS_SOURCES = [
    {"name": "OpenAI", "weight": 3.0, "category": "company",
     "url": "https://openai.com/news/rss.xml"},
    {"name": "Google DeepMind", "weight": 3.0, "category": "company",
     "url": "https://deepmind.google/blog/rss.xml"},
    {"name": "Google AI", "weight": 2.5, "category": "company",
     "url": "https://blog.google/technology/ai/rss/"},
    {"name": "Microsoft Research", "weight": 2.0, "category": "company",
     "url": "https://www.microsoft.com/en-us/research/feed/"},
    {"name": "NVIDIA", "weight": 2.0, "category": "company",
     "url": "https://blogs.nvidia.com/feed/"},
    {"name": "Hugging Face Blog", "weight": 2.0, "category": "company",
     "url": "https://huggingface.co/blog/feed.xml"},
    {"name": "TechCrunch AI", "weight": 2.0, "category": "news",
     "url": "https://techcrunch.com/category/artificial-intelligence/feed/"},
    {"name": "The Verge AI", "weight": 1.8, "category": "news",
     "url": "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml"},
    {"name": "MIT Technology Review AI", "weight": 2.0, "category": "news",
     "url": "https://www.technologyreview.com/topic/artificial-intelligence/feed"},
    {"name": "Ars Technica AI", "weight": 1.8, "category": "news",
     "url": "https://arstechnica.com/ai/feed/"},
    {"name": "BAIR Blog", "weight": 1.5, "category": "company",
     "url": "https://bair.berkeley.edu/blog/feed.xml"},
    # added Nov 2026: more labs, more outlets, and policy coverage
    {"name": "Google Research", "weight": 2.5, "category": "company",
     "url": "https://research.google/blog/rss/"},
    {"name": "Apple ML Research", "weight": 2.0, "category": "company",
     "url": "https://machinelearning.apple.com/rss.xml"},
    {"name": "Meta Engineering (ML)", "weight": 1.8, "category": "company",
     "url": "https://engineering.fb.com/category/ml-applications/feed/"},
    {"name": "AWS Machine Learning", "weight": 1.2, "category": "company",      # many how-to posts: lower weight
     "url": "https://aws.amazon.com/blogs/machine-learning/feed/"},
    {"name": "Wired AI", "weight": 1.8, "category": "news",
     "url": "https://www.wired.com/feed/tag/ai/latest/rss"},
    {"name": "IEEE Spectrum AI", "weight": 1.8, "category": "news",
     "url": "https://spectrum.ieee.org/feeds/topic/artificial-intelligence.rss"},
    {"name": "The Decoder", "weight": 1.5, "category": "news",
     "url": "https://the-decoder.com/feed/"},
    {"name": "Import AI", "weight": 1.5, "category": "news",
     "url": "https://importai.substack.com/feed"},
    {"name": "The Guardian AI", "weight": 1.8, "category": "news",           # policy, law and society
     "url": "https://www.theguardian.com/technology/artificialintelligenceai/rss"},
    {"name": "Politico Europe Tech", "weight": 1.8, "category": "news", "ai_only": True,   # EU AI policy
     "url": "https://www.politico.eu/section/technology/feed/"},
    # No usable feed: Anthropic and xAI disallow automated access in robots.txt (we respect it; their news
    # still arrives via the outlets above). Mistral and Meta AI pages have no dates. Qwen's blog stopped in 2025.
    # r/MachineLearning was removed: Reddit now blocks automated feed access (404/429)
    # and its terms restrict scraping.
]

ARXIV_CATEGORIES = ["cs.AI", "cs.LG", "cs.CL"]

KEYWORDS = ["llm", "model", "gpt", "claude", "gemini", "llama", "open-source", "benchmark",
            "agent", "reasoning", "multimodal", "release", "funding", "acquires", "launch",
            "transformer", "diffusion", "rlhf", "inference", "gpu", "chip"]

USER_AGENT = "ai-flashcards/1.0 (personal, non-commercial project)"
