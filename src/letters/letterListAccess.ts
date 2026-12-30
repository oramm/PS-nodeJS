import { privateLetter, visible } from '../mailboxes/mailPrivacy';
import { ProjectScope, SystemRoleName, UserData } from '../types/sessionTypes';
import { makeProjectScopeCondition } from '../tools/ProjectScope';

type LetterReader = Pick<UserData, 'enviId' | 'systemRoleName'>;

function externalJoin(userData: LetterReader) {
    if (userData.systemRoleName !== SystemRoleName.EXTERNAL_USER) return '';
    return `JOIN Persons_Contracts ON Persons_Contracts.ContractId = Contracts.Id
            AND Persons_Contracts.PersonId = ${userData.enviId}`;
}

/** Wspólny zbiór rejestru i korespondencji przed filtrami użytkownika. */
export function letterListAccess(userData: LetterReader, scope: ProjectScope | undefined, milestoneParentType: 'CONTRACT' | 'OFFER') {
    const milestoneParentTypeCondition =
        milestoneParentType === 'CONTRACT'
            ? 'Milestones.ContractId IS NOT NULL'
            : 'Milestones.OfferId IS NOT NULL';
    return {
        from: `FROM Letters
            JOIN Letters_Cases ON Letters_Cases.LetterId = Letters.Id
            JOIN Cases ON Letters_Cases.CaseId = Cases.Id
            JOIN CaseTypes ON Cases.TypeId = CaseTypes.Id
            JOIN Milestones ON Milestones.Id = Cases.MilestoneId
            LEFT JOIN Contracts ON Contracts.Id = Milestones.ContractId
            LEFT JOIN Offers ON Offers.Id = Letters.OfferId
            LEFT JOIN Projects ON Letters.ProjectId = Projects.Id
            JOIN Letters_Entities ON Letters_Entities.LetterId = Letters.Id
            JOIN Entities ON Letters_Entities.EntityId = Entities.Id
            ${externalJoin(userData)}`,
        where: `${visible(userData, privateLetter('Letters'))} AND ${milestoneParentTypeCondition}
            AND ${makeProjectScopeCondition('Contracts.ProjectOurId', scope)}
            AND ${makeProjectScopeCondition('Projects.OurId', scope)}`,
    };
}
