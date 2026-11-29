import { Router } from "express";
import { chatResume, importResume } from "../controllers/resume.controller.js";

export const resumeRouter = Router();

resumeRouter.post("/chat", chatResume);
resumeRouter.post("/import", importResume);
