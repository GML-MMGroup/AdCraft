"""Music choices when the guided project cannot generate an audio track."""

from app.schemas.agent_canvas_guided_interactions import (
    GuidedChoiceOptionV1,
    GuidedQuestionnaireV1,
    GuidedQuestionV1,
)
from app.schemas.agent_canvas_creative_session import GuidedSessionStateV2


BGM_QUESTION_ID = "production_music_source"


def bgm_questionnaire(locale: str) -> GuidedQuestionnaireV1:
    zh = locale.lower().startswith("zh")
    return GuidedQuestionnaireV1(
        questions=(
            GuidedQuestionV1(
                question_id=BGM_QUESTION_ID,
                prompt=(
                    "没有可用的默认音频模型。你想如何添加配乐？"
                    if zh
                    else "No default audio model is available. How would you like to proceed?"
                ),
                options=(
                    GuidedChoiceOptionV1(
                        option_id="retry_audio",
                        title="设置音频模型后重试"
                        if zh
                        else "Retry after setting up an audio model",
                        summary=(
                            "请先在模型设置中选择默认音频模型，再提交此选项。"
                            if zh
                            else "Choose a default audio model in model settings before submitting."
                        ),
                    ),
                    GuidedChoiceOptionV1(
                        option_id="own_track",
                        title="使用自己的音乐" if zh else "Use my own track",
                        summary=(
                            "打开剪辑节点，上传自己的音乐并添加到音轨。"
                            if zh
                            else "Open Editing, upload your music and add it to the audio track."
                        ),
                    ),
                    GuidedChoiceOptionV1(
                        option_id="skip_music",
                        title="不加配乐" if zh else "Continue without music",
                        summary="直接进入剪辑。"
                        if zh
                        else "Proceed to editing without generating a track.",
                    ),
                ),
            ),
        )
    )


def music_fallback(session: GuidedSessionStateV2) -> str | None:
    for item in reversed(session.journey.transition_evidence):
        if item.evidence_kind == "bgm_excluded":
            choice = item.evidence_id.partition(":")[0]
            return choice if choice in {"missing_audio", "own_track", "skip_music"} else None
    return None
