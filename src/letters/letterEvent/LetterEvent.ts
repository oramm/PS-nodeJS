import { drive_v3 } from 'googleapis';
import BusinessObject from '../../BussinesObject';
import {
    LetterEventData,
    PersonData,
} from '../../types/types';

/**
 * Przy odczytywaniu z bazy danych, jeśli w bazie danych jest zapisany JSON, to trzeba go przekonwertować na obiekt
 * Przy zapiswaniu do bazy danych, jeśli zapisywany obiekt ma pole, które jest obiektem, to trzeba je przekonwertować na JSON
 */
export default class LetterEvent
    extends BusinessObject
    implements LetterEventData
{
    id?: number;
    letterId: number;
    _editor: PersonData;
    eventType: string;
    _lastUpdated?: string;
    comment?: string | null;
    additionalMessage?: string | null;
    versionNumber?: number | null;
    _recipients?: PersonData[] | null;
    recipientsJSON?: string | null | undefined;
    gdFilesJSON?: string | null | undefined;
    _gdFilesBasicData?: drive_v3.Schema$File[] | undefined;
    isByAgent?: 1;

    constructor(initParamObject: LetterEventData) {
        super({ ...initParamObject, _dbTableName: 'LetterEvents' });
        this._editor = initParamObject._editor;
        if (!initParamObject.letterId)
            throw new Error('Letter id is not defined');

        this.letterId = initParamObject.letterId;
        this.eventType = initParamObject.eventType;
        this._lastUpdated = initParamObject._lastUpdated;
        this.comment = initParamObject.comment || null;
        this.additionalMessage = initParamObject.additionalMessage || null;
        this.versionNumber = initParamObject.versionNumber || null;
        this.gdFilesJSON = initParamObject.gdFilesJSON || null;
        this._gdFilesBasicData =
            initParamObject._gdFilesBasicData ||
            (this.gdFilesJSON ? JSON.parse(this.gdFilesJSON) : undefined);
        this.recipientsJSON = initParamObject.recipientsJSON || null;
        this.isByAgent = initParamObject.isByAgent;
        this._recipients =
            initParamObject._recipients ||
            (this.recipientsJSON ? JSON.parse(this.recipientsJSON) : undefined);
    }
}
