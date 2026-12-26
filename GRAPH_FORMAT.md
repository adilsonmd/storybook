# Formato de Grafo JSON (`storybook-graph/v1`)

Cada história registrada no StoryBook é salva no banco SQLite3 (`data/storybook.db`) e automaticamente espelhada em um arquivo JSON legível por humanos, softwares e IAs em:

```
data/stories/<slug-da-historia>.graph.json
```

## Estrutura

```json
{
  "format": "storybook-graph/v1",
  "story": {
    "slug": "o-farol-de-mare-baixa",
    "title": "O Farol de Maré Baixa",
    "subtitle": "Crônica de uma carta encontrada sob a areia",
    "author": "Seu Nome",
    "genre": "Mistério Literário",
    "synopsis": "Resumo geral da obra."
  },
  "nodes": [
    {
      "key": "char-elena",
      "type": "character",
      "name": "Elena",
      "summary": "Resumo curto da personagem.",
      "details": "Notas completas."
    },
    {
      "key": "loc-ponte",
      "type": "location",
      "name": "Ponte Antiga",
      "summary": "Local onde os acontecimentos se cruzam.",
      "details": "Detalhes descritivos."
    },
    {
      "key": "event-encontro",
      "type": "event",
      "name": "O encontro na neblina",
      "summary": "O que aconteceu neste momento.",
      "details": "Narrativa detalhada.",
      "chrono_order": 5,
      "chrono_label": "22 de Outubro, Ano Atual"
    }
  ],
  "edges": [
    {
      "source": "char-elena",
      "target": "event-encontro",
      "relation": "participou_de",
      "description": "Chegou antes do amanhecer."
    },
    {
      "source": "event-encontro",
      "target": "loc-ponte",
      "relation": "ocorreu_em",
      "description": ""
    }
  ]
}
```

## Regras para adicionar novos elementos externamente

1. **Chave única (`key`)**: Cada nó possui uma `key` legível (`event-...`, `char-...`, `loc-...`). As arestas usam `source` e `target` com essas mesmas `key`s, sem depender de IDs internos do SQLite.
2. **Tipos permitidos (`type`)**: `"event"`, `"character"` ou `"location"`.
3. **Ordem cronológica**: Apenas nós do tipo `"event"` usam `chrono_order` (número, aceita decimais como `2.5` para inserir entre dois eventos) e `chrono_label` (texto livre de data/época).
4. **Relações (`relation`)**: Texto livre (ex.: `participou_de`, `ocorreu_em`, `conhece`, `precede`, `causou`, `levou_a`, `aliado_de`, `inimigo_de`, `localizado_em`).
5. **Como importar as novidades**:
   - **Pelo arquivo em disco**: Edite `data/stories/<slug>.graph.json`, abra a história no navegador → aba **Arquivo JSON / IA** → clique em **Sincronizar alterações do arquivo em disco**.
   - **Pela interface web**: Cole ou envie o JSON (completo ou apenas os novos nós/arestas) e clique em **Mesclar com a história**.
   - **Via API HTTP**: `POST /api/stories/<id>/import` com `{ "mode": "merge", "graph": { ... } }`.
