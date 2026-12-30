"""A pasted file stays discoverable from its chat after conversion and extraction."""

from collections.abc import Awaitable, Callable
from pathlib import Path

from hindsight_client import Hindsight

from hindsight_system_tests import LLMStub
from hindsight_system_tests.payloads import consolidation, extracted, fact


async def test_the_paste_and_its_chat_remain_separate_documents(
    client: Hindsight, llm: LLMStub, bank_id: str, settled: Callable[[str], Awaitable[None]], tmp_path: Path
) -> None:
    chat = "User: Review the rehearsal notes in Pasted text.txt.\nAssistant: Reviewed."
    paste = "Thursday rehearsal\n\nAlice plays the cello.\nMeet at Café Luna."
    llm.on_step("extract_facts", contains="Review the rehearsal notes").returns(extracted())
    llm.on_step("extract_facts", contains="Thursday rehearsal").returns(extracted(fact("Alice plays the cello")))
    llm.on_step("consolidate").returns(consolidation())

    chat_id = "conversation:rehearsal"
    await client.aretain(
        bank_id=bank_id,
        content=chat,
        document_id=chat_id,
        metadata={"source": "chat", "harness": "codex", "session_id": "rehearsal", "ref_id": chat_id},
        tags=["source:chat", "harness:codex"],
    )
    upload = tmp_path / "Pasted text.txt"
    upload.write_text(paste, encoding="utf-8")
    file_id = "attachment:rehearsal:abcd1234"
    metadata = {
        "source": "attachment",
        "harness": "codex",
        "session_id": "rehearsal",
        "ref_id": file_id,
        "conversation_id": chat_id,
        "filename": upload.name,
    }
    tags = ["source:attachment", "harness:codex", "session:rehearsal"]
    await client.aretain_files(
        bank_id=bank_id,
        files=[upload],
        files_metadata=[{"document_id": file_id, "metadata": metadata, "tags": tags}],
    )
    await settled(bank_id)

    # A reader knows the session but has neither the local file nor its digest.
    listing = await client.documents.list_documents(bank_id, tags=["session:rehearsal"], tags_match="all_strict")
    assert [item.id for item in listing.items] == [file_id]
    attachment = await client.documents.get_document(bank_id, listing.items[0].id)
    assert attachment.original_text == paste
    assert attachment.document_metadata == metadata
    assert sorted(attachment.tags or []) == sorted(tags)
    conversation = await client.documents.get_document(bank_id, attachment.document_metadata["conversation_id"])
    assert conversation.original_text == chat
