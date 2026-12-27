import express from 'express';
import { app } from '../index';
import NoteController from './NoteController';
import { route } from './TopicRouters';
import { id } from './TopicValidator';

app.get('/v2/notes', route((req) => NoteController.list(req.query)));
app.post('/v2/notes', route((req, actor) => NoteController.create(actor, req.body)));
app.post('/v2/notes/transcription', express.raw({ type: 'audio/*', limit: '10mb' }),
    route((req, actor) => NoteController.transcribe(actor, req.headers['content-type'], req.body)));
app.put('/v2/notes/:id', route((req, actor) => NoteController.update(actor, id(req.params.id), req.body)));
app.delete('/v2/notes/:id', route((req, actor) => NoteController.remove(actor, id(req.params.id))));
app.get('/v2/notes/:id/photos/:photoId', route((req, _actor, res) => {
    res.type('image/jpeg');
    return NoteController.photo(id(req.params.id), id(req.params.photoId, 'photoId'));
}));
