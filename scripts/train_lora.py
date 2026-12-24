# -*- coding: utf-8 -*-
"""
Treina LoRA de PT-BR para o Trama em cima de Llama-3.2-3B-Instruct (RTX 3060 12GB, 4-bit).

Uso (dentro de um ambiente com torch+cuda e unsloth instalados; no Windows, WSL2 é o
caminho documentado da Unsloth):
    python scripts/train_lora.py

Entrada: dataset/trama-rp-ptbr-v1.json (ShareGPT com system).
Saída:   models/lora-trama-ptbr/ (adaptador) — depois exporte p/ GGUF com llama.cpp
         (convert-lora + llama-quantize) e sirva no llama.service do servidor.
"""
from unsloth import FastLanguageModel
from trl import SFTTrainer, SFTConfig
import torch

MAX_SEQ = 4096

model, tokenizer = FastLanguageModel.from_pretrained(
    model_name="unsloth/Llama-3.2-3B-Instruct-bnb-4bit",
    max_seq_length=MAX_SEQ,
    dtype=None,          # None = bf16/fp16 automático
    load_in_4bit=True,   # cabe na 3060 12GB
)

model = FastLanguageModel.get_peft_model(
    model,
    r=16,
    lora_alpha=16,
    lora_dropout=0,
    target_modules=[
        "q_proj", "k_proj", "v_proj", "o_proj",
        "gate_proj", "up_proj", "down_proj",
    ],
    use_rslora=True,
    loftq_init=False,
)

trainer = SFTTrainer(
    model=model,
    tokenizer=tokenizer,
    train_dataset="dataset/trama-rp-ptbr-v1.json",
    args=SFTConfig(
        num_train_epochs=2,
        per_device_train_batch_size=2,
        gradient_accumulation_steps=8,
        learning_rate=2e-4,
        lr_scheduler_type="cosine",
        warmup_steps=10,
        logging_steps=5,
        save_strategy="epoch",
        output_dir="models/lora-trama-ptbr-runs",
        max_seq_length=MAX_SEQ,
        dataset_text_field=None,   # usa o loader ShareGPT padrão
        dataset_kwargs={"skip_prepare_dataset": False},
        report_to="none",
    ),
)

trainer.train()

model.save_pretrained("models/lora-trama-ptbr")
tokenizer.save_pretrained("models/lora-trama-ptbr")
print("OK: adaptador salvo em models/lora-trama-ptbr")