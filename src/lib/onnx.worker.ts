import { attachOnnxWorkerHandler, type OnnxRuntimeWebLike } from "@pelen/kit/ui";
import * as ort from "onnxruntime-web";

attachOnnxWorkerHandler(ort as unknown as OnnxRuntimeWebLike);
