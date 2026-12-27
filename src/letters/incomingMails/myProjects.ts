import FavoriteProjectRepository from '../../persons/favoriteProjects/FavoriteProjectRepository';
import ProjectAssignmentRepository from '../../persons/projectAssignments/ProjectAssignmentRepository';
import { ProjectScope } from '../../types/sessionTypes';

/** „Moje projekty”: przypisane i ulubione. Skrót, nie uprawnienie. Bez żadnego projektu `undefined`, czyli wszystkie. */
export async function myProjects(personId: number, scope?: ProjectScope): Promise<string[] | undefined> {
    const [assigned, favorites] = await Promise.all([
        ProjectAssignmentRepository.findMembership({ personId }), FavoriteProjectRepository.find(personId, scope),
    ]);
    const ids = [...new Set([...assigned.map(edge => edge.projectOurId), ...favorites.map(project => project.ourId)])];
    return ids.length ? ids : undefined;
}
